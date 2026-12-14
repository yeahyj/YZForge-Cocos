import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { defineAssetKey, defineViewKey, type AssetKind, type AssetTypeMap, type ScopeContract } from '@forge/contracts';
import { Scope, SystemClockDriver } from '@forge/core';
import { AssetCache, DeviceProfiler, UIManager } from '@forge/runtime';
import { capturePreview, evaluateDevice } from '../tools/forge/device-report.mjs';
import { compareBench } from '../tools/forge/performance.mjs';
import { createMemoryNodeHost } from './helpers/memory-node-host.ts';

const context = {
    platform: 'web',
    tier: 'medium',
    deviceClass: 'test',
    scenario: 'fixture',
    build: 'unit',
} as const;

function testReport(deltaMs = 16, leak = false) {
    const root = new Scope();
    const cache = new AssetCache({
        load: async () => {
            throw Error('unused');
        },
        release() {},
    });
    const profiler = new DeviceProfiler(context, cache, root);
    for (let i = 0; i < 3; i++) {
        for (let n = 0; n < 100; n++) profiler.recordFrame(deltaMs);
        if (leak) root.child('orphan').onDispose(() => {});
        profiler.checkpoint(1000000 + i * 250);
    }
    root.dispose();
    cache.dispose();
    return profiler.report();
}

it('excludes background intervals and clock changes and unregisters the profiler', () => {
    const root = new Scope(),
        cache = new AssetCache({
            load: async () => {
                throw Error('unused');
            },
            release() {},
        }),
        profiler = new DeviceProfiler(context, cache, root);
    let time = 100,
        notify!: () => void,
        frame!: () => void,
        removed = 0;
    const clock = {
        epoch: 0,
        background: false,
        continuesInBackground: false,
        monotonicMs: () => time,
        deviceNowMs: () => time,
        wake: () => () => {},
        onStateChange(callback: () => void) {
            notify = callback;
            return () => {
                removed++;
            };
        },
    };
    const stop = profiler.watch(clock, (tick) => {
        frame = tick;
        return () => {
            removed++;
        };
    });
    assert.throws(() => profiler.watch(clock, () => () => {}), { code: 'FORGE_PROFILE_ACTIVE' });
    assert.throws(() => profiler.recordFrame(16), { code: 'FORGE_PROFILE_ACTIVE' });
    frame();
    time += 16;
    frame();
    clock.background = true;
    notify();
    time += 60000;
    frame();
    clock.background = false;
    notify();
    frame();
    time += 18;
    frame();
    time += 18000;
    notify();
    frame();
    stop();
    assert.equal(removed, 2);
    frame();
    time += 17;
    frame();
    const report = profiler.report();
    assert.deepEqual([report.frames, report.p50Ms, report.p95Ms, report.maxMs], [2, 16, 18, 18]);
    assert.throws(
        () =>
            profiler.watch(clock, () => {
                throw Error('setup');
            }),
        /setup/,
    );
    const stopAgain = profiler.watch(clock, () => () => {});
    stopAgain();
    profiler.dispose();
    assert.throws(() => profiler.recordFrame(16), { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(root.inspect().children.length, 0);
    cache.dispose();
    root.dispose();
});

it('counts each frame once and tracks transient residency only in the measurement window', async () => {
    const owner = new Scope();
    const cache = new AssetCache(
        {
            async load<K extends AssetKind>() {
                return { asset: {} as AssetTypeMap[K] };
            },
            release() {},
        },
        { maxLruBytes: 0 },
    );
    const mib = 1024 * 1024;
    const load = async (size: number) => {
        const id = 'asset' + size;
        const key = { ...defineAssetKey(id, 'test', id, 'JsonAsset'), estimatedBytes: size * mib };
        (await cache.acquire(key, owner)).release();
    };
    await load(64);
    const profile = new DeviceProfiler(context, cache, owner);
    const frames = new Set<() => void>();
    let time = 0;
    const watch = () =>
        profile.watch(
            {
                epoch: 0,
                background: false,
                continuesInBackground: false,
                monotonicMs: () => time,
                deviceNowMs: () => time,
                wake: () => () => {},
                onStateChange: () => () => {},
            },
            (tick) => {
                frames.add(tick);
                return () => frames.delete(tick);
            },
        );
    watch();
    for (let i = 0; i < 2; i++) assert.throws(watch, { code: 'FORGE_PROFILE_ACTIVE' });
    for (let i = 0; i <= 300; i++) {
        for (const frame of frames) frame();
        time += 16;
        if (i === 30 || i === 60 || i === 100) profile.checkpoint();
        if (i === 100) {
            assert.equal(profile.report().frames, 100);
            assert.equal(evaluateDevice(profile.report()).ok, false);
        }
    }
    assert.equal(evaluateDevice(profile.report(), { 'max-peak-mib': '1' }).ok, true);
    await load(8);
    assert.equal(evaluateDevice(profile.report(), { 'max-peak-mib': '1' }).ok, false);
    profile.checkpoint();
    assert.deepEqual(
        profile.report().checkpoints.map((c) => c.peakBytes),
        [0, 0, 0, 8 * mib],
    );
    assert.equal(cache.inspect().peakBytes, 64 * mib);
    profile.dispose();
    assert.equal(frames.size, 0);
    await load(32);
    assert.equal(profile.report().peakAssetBytes, 8 * mib);
    owner.dispose();
    cache.dispose();
});

it('imports profiler output and gates leaked ownership, timing, process memory and relative trends', () => {
    const clean = testReport();
    assert.equal(evaluateDevice(JSON.parse(JSON.stringify(clean))).ok, true);
    const leaking = evaluateDevice(testReport(16, true));
    assert.equal(leaking.ok, false);
    assert.deepEqual(leaking.summary.growth.scopeCount, { net: 2, increasingSteps: 2 });
    assert.equal(evaluateDevice(testReport(26)).ok, false);
    assert.equal(
        evaluateDevice({ ...clean, p99Ms: 71, maxMs: 200 }, { 'max-p99-ms': '45', 'max-frame-ms': '90' }).diagnostics
            .length,
        2,
    );
    assert.equal(evaluateDevice(testReport(19), {}, clean).ok, false);
    assert.equal(evaluateDevice(testReport(19), { 'max-regression': '20' }, clean).ok, true);
    assert.equal(evaluateDevice(clean, { 'max-process-growth-mib': '0' }).ok, false);
    assert.equal(evaluateDevice(clean, { 'min-frames': '301' }).ok, false);
    assert.throws(() => evaluateDevice(clean, {}, { ...clean, deviceClass: 'other' }), /Incompatible/);
    assert.throws(() => evaluateDevice(clean, {}, { ...clean, scenario: 'other' }), /Incompatible/);
});

it('rejects growth confined to a mounted UI tree and counts in-flight work once per root', async (t) => {
    const app = new Scope('app');
    t.after(() => app.dispose());
    const host = createMemoryNodeHost();
    const assets = app.own(
        new AssetCache({
            async load() {
                throw Error('unused');
            },
            release() {},
        }),
    );
    const ui = app.own(
        new UIManager({ host, rootNode: host.createNode('root'), assets, clock: new SystemClockDriver() }),
    );
    const key = defineViewKey<void, void, 'page'>('test.home', 'page');
    let page!: ScopeContract;
    ui.register({
        key,
        createView: () => ({
            node: host.createNode('page'),
            onMount(session) {
                page = session.scope;
            },
        }),
    });
    await ui.navigate(key);
    const profiler = new DeviceProfiler(context, assets, app, ui);
    const pending = [app.child('worker').guardAsync(Promise.resolve())];
    for (let i = 0; i < 3; i++) {
        for (let n = 0; n < 110; n++) profiler.recordFrame(16);
        const leaked = page.child('leaked');
        leaked.onDispose(() => {});
        pending.push(leaked.guardAsync(Promise.resolve()));
        profiler.checkpoint();
    }
    await Promise.all(pending);
    const report = profiler.report();
    assert.deepEqual(
        report.checkpoints.map((c) => c.scopeTasks),
        [2, 3, 4],
    );
    const result = evaluateDevice(report);
    assert.equal(result.ok, false);
    for (const metric of ['scopeCount', 'cleanupCount', 'scopeTasks'])
        assert.deepEqual(result.summary.growth[metric], { net: 2, increasingSteps: 2 });
});

it('rejects malformed device samples, missing counters, repeated checkpoints and unresolved loaders', () => {
    const clean = testReport();
    for (const value of [
        {},
        { ...clean, schema: 'forge/device/v1' },
        { ...clean, peakAssetBytes: -1 },
        { ...clean, p50Ms: NaN },
        { ...clean, p95Ms: 4 },
        { ...clean, maxMs: Infinity },
        { ...clean, checkpoints: [] },
        { ...clean, checkpoints: Array(3).fill(clean.checkpoints[0]) },
        { ...clean, checkpoints: clean.checkpoints.map((c) => ({ ...c, activeLeases: undefined })) },
        { ...clean, checkpoints: clean.checkpoints.map((c) => ({ ...c, peakBytes: 0, residentBytes: 1 })) },
    ])
        assert.throws(() => evaluateDevice(value));
    const unresolved = { ...clean, checkpoints: clean.checkpoints.map((c) => ({ ...c, inFlight: 1 })) };
    assert.equal(evaluateDevice(unresolved).ok, false);
    assert.throws(() => evaluateDevice(clean, { 'max-p95-ms': 'Infinity' }), /Invalid/);
});

it('runs the device acceptance CLI against an isolated unit fixture and refuses to overwrite an input', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'forge-performance-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = join(dir, 'input.json'),
        output = join(dir, 'output.json');
    const run = (...args: string[]) =>
        spawnSync(process.execPath, ['tools/forge/device-report.mjs', ...args], { encoding: 'utf8' });
    const original = JSON.stringify(testReport());
    await writeFile(input, original);
    const result = run('--input', input, '--output', output, '--baseline', input);
    assert.equal(result.status, 0, result.stdout);
    assert.equal(JSON.parse(await readFile(output, 'utf8')).ok, true);
    assert.equal(run('--input', input, '--output', input).status, 1);
    const alias = join(dir, 'alias.json');
    const baseline = join(dir, 'baseline.json');
    await writeFile(baseline, original);
    await link(baseline, alias);
    assert.equal(run('--input', input, '--baseline', baseline, '--output', alias).status, 1);
    assert.equal(await readFile(baseline, 'utf8'), original);
    if (process.platform === 'win32')
        assert.equal(run('--input', input, '--output', toNamespacedPath(input)).status, 1);
    assert.equal(await readFile(input, 'utf8'), original);
    assert.equal(run('--input', input, '--output', output).status, 0);
    assert.equal(run('--input', input, '--max-p95-ms', '1').status, 1);
    assert.equal(run('--input', input, '--preview', 'gpu').status, 1);
    assert.equal(run('--input', input, '--size', '960x540').status, 1);
    assert.equal(run('--preview', 'unknown').status, 1);
    await writeFile(output, JSON.stringify({ ok: false, report: testReport() }));
    assert.equal(run('--input', output, '--baseline', input).status, 0);
    assert.equal(run().status, 1);
});

it('uses a real preview report and rejects renderer fallback and changes to the sampled window', async () => {
    const input = testReport();
    const state = {
        frame: { frames: 60 },
        app: { background: false },
        ui: { input: { focused: 1 }, pages: [{ instanceId: 1, viewId: 'town.home' }], overlays: [], popups: [] },
        assets: { inFlightCount: 0 },
    };
    let renderer = 'ANGLE (SwiftShader)',
        moved = false;
    const gl = { getExtension: () => ({}), getParameter: () => renderer };
    const canvas = { width: 800, height: 400, getContext: () => gl };
    let resized = false;
    const context = {
        cc: {
            Size: class {
                constructor(
                    public width: number,
                    public height: number,
                ) {}
            },
            screen: {
                set windowSize(size: { width: number; height: number }) {
                    Object.assign(canvas, size);
                    resized = true;
                },
            },
        },
        document: { querySelector: () => canvas },
        __FORGE_DEVTOOLS__: {
            snapshot: () => state,
            profile: (deviceClass: string, scenario: string) => {
                if (moved) state.ui.input.focused++;
                return { ...input, deviceClass, scenario };
            },
        },
    };
    const client = {
        withPreview: (_options: unknown, run: (client: unknown) => unknown) =>
            run({ evaluate: (expression: string) => runInNewContext(expression, context) }),
        until: async (read: () => boolean) => assert.equal(read(), true),
    };
    const sample = await capturePreview('software', client);
    for (const invalid of ['0x400', '-1x80', '800X400', '800x400x1', '4097x200', '800x400;true'])
        await assert.rejects(capturePreview('software', client, invalid), /Expected --size/);
    assert.match(sample.deviceClass, /-software$/);
    assert.equal(sample.scenario, 'idle-town.home-800x400');
    assert(!JSON.stringify(sample).includes(renderer));
    const sized = await capturePreview(
        'software',
        {
            ...client,
            withPreview: (_options: unknown, run: (client: unknown) => unknown) =>
                run({
                    send: async (method: string) => assert.equal(method, 'Emulation.setDeviceMetricsOverride'),
                    evaluate: (expression: string) => runInNewContext(expression, context),
                }),
            until: async (read: () => boolean) => {
                if (resized) {
                    assert.equal(read(), false);
                    state.frame.frames += 60;
                }
                assert.ok(read());
            },
        },
        '960x540',
    );
    assert.equal(sized.scenario, 'idle-town.home-960x540');
    assert.throws(() => evaluateDevice(sized, {}, sample), /Incompatible device baseline scenario/);
    Object.assign(canvas, { width: 800, height: 400 });
    await assert.rejects(capturePreview('gpu', client), /Unexpected WebGL/);
    renderer = 'ANGLE (Direct3D11)';
    const gpu = await capturePreview('gpu', client);
    assert.throws(() => evaluateDevice(gpu, {}, sample), /Incompatible/);
    moved = true;
    await assert.rejects(capturePreview('gpu', client), /focused window changed/);
});

it('requires matching benchmark environments, work and storage metrics and detects regressions outside jitter', () => {
    const baseline = {
        schema: 'forge/bench/v1',
        suite: 'framework',
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        warmups: 2,
        samples: 7,
        medianMs: { short: 0.01, normal: 10 },
        storage: { bytes: 100, mini: [{ reads: 10 }] },
    };
    const passing = { ...baseline, medianMs: { short: 0.18, normal: 12.5 } };
    assert.deepEqual(compareBench(passing, baseline), []);
    const failed = {
        ...baseline,
        medianMs: { short: 0.3, normal: 12.6 },
        storage: { bytes: 100, mini: [{ reads: 11 }] },
    };
    assert.equal(compareBench(failed, baseline).length, 3);
    for (const other of [
        { ...baseline, suite: 'other' },
        { ...baseline, node: 'not-equal' },
        { ...baseline, medianMs: { short: 0.01 } },
        { ...baseline, storage: { bytes: 100 } },
        { ...baseline, storage: { bytes: Infinity, mini: [{ reads: 10 }] } },
    ])
        assert.throws(() => compareBench(passing, other));
});
