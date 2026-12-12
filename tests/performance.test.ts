import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { Scope } from '@forge/core';
import { AssetCache, DeviceProfiler } from '@forge/runtime';
import { evaluateDevice } from '../tools/forge/device-report.mjs';
import { compareBench } from '../tools/forge/performance.mjs';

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
    assert.equal(evaluateDevice(testReport(19), {}, clean).ok, false);
    assert.equal(evaluateDevice(testReport(19), { 'max-regression': '20' }, clean).ok, true);
    assert.equal(evaluateDevice(clean, { 'max-process-growth-mib': '0' }).ok, false);
    assert.equal(evaluateDevice(clean, { 'min-frames': '301' }).ok, false);
    assert.throws(() => evaluateDevice(clean, {}, { ...clean, deviceClass: 'other' }), /Incompatible/);
    assert.throws(() => evaluateDevice(clean, {}, { ...clean, scenario: 'other' }), /Incompatible/);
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
    assert.equal(run().status, 1);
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
