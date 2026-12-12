import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetTypeMap, type MemoryPressureLevel } from '@forge/contracts';
import { Scope } from '@forge/core';
import { AssetCache, createResourcePolicy, RuntimeTelemetry } from '@forge/runtime';
import { miniGameMemoryWarnings, nativeMemoryWarnings } from '../assets/forge/runtime/resource-policy.ts';

const key = (id: string) => defineAssetKey(id, 'ui', id, 'SpriteFrame');
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(maxConcurrentLoads = 1, maxLruBytes = 4096, wait?: () => Promise<void>, telemetry?: RuntimeTelemetry) {
    const started: string[] = [],
        released: string[] = [];
    let running = 0,
        peak = 0;
    const cache = new AssetCache(
        {
            async load<K extends AssetKind>(entry: { id: string }) {
                started.push(entry.id);
                running++;
                peak = Math.max(peak, running);
                await wait?.();
                running--;
                return { asset: {} as AssetTypeMap[K], byteSize: 128 };
            },
            release(entry) {
                released.push(entry.id);
            },
        },
        { maxConcurrentLoads, maxLruBytes, telemetry },
    );
    return { cache, started, released, peak: () => peak };
}

for (const enabled of [false, true]) {
    it('rejects a warm lease if its owner closes in the calling turn, telemetry=' + enabled, async () => {
        const telemetry = enabled ? new RuntimeTelemetry() : undefined;
        const owner = new Scope();
        const { cache: assets, started, released } = fixture(1, 0, undefined, telemetry);
        const clip = key('portrait');
        const first = await assets.acquire(clip, owner);
        const warm = assets.acquire(clip, owner);
        assert.equal(assets.inspect().activeLeaseCount, 2);
        owner.dispose();
        assert(first.released);
        await assert.rejects(warm, { code: 'FORGE_SCOPE_DISPOSED' });
        assert.deepEqual(
            [started.length, released.length, assets.inspect().residentCount, assets.inspect().activeLeaseCount],
            [1, 1, 0, 0],
        );
        if (telemetry) {
            const hit = telemetry.inspect('asset').find((sample) => sample.cache === 'warm');
            assert.equal(hit?.outcome, 'cancelled');
        }
        assets.dispose();
    });
}

it('checks warm lease ownership again when the telemetry continuation delivers it', async () => {
    const owner = new Scope();
    const telemetry = new RuntimeTelemetry();
    const { cache: assets } = fixture(1, 4096, undefined, telemetry);
    const clip = key('portrait');
    (await assets.acquire(clip, owner)).release();
    const warm = assets.acquire(clip, owner);
    await Promise.resolve();
    owner.dispose();
    await assert.rejects(warm, { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(telemetry.inspect('asset').at(-1)?.outcome, 'cancelled');
    assert.equal(assets.inspect().lruCount, 1);
    const other = new Scope();
    const valid = await assets.acquire(clip, other);
    assert(!valid.released);
    assert.equal(telemetry.inspect('asset').at(-1)?.outcome, 'ok');
    other.dispose();
    assets.dispose();
});

it('promotes shared requests, restores priority on cancellation and skips unowned requests', async () => {
    const { cache, started } = fixture();
    const root = new Scope(),
        a = root.child('A'),
        b = root.child('B');
    const requests = [
        cache.acquire(key('x'), root, 'background'),
        cache.acquire(key('y'), root, 'background'),
        cache.acquire(key('z'), root),
        cache.acquire(key('x'), a, 'critical'),
        cache.acquire(key('y'), b, 'critical'),
        cache.acquire(key('w'), a, 'critical'),
        cache.acquire(key('z2'), root),
    ];
    const results = Promise.allSettled(requests);
    assert.equal(cache.inspect().queuedCount, 5);
    a.dispose();
    assert.equal(cache.inspect().queuedCount, 4);
    const finished = await results;
    for (const index of [3, 5]) {
        const failure = finished[index];
        assert(failure.status === 'rejected');
        assert.equal(failure.reason.code, 'FORGE_SCOPE_DISPOSED');
    }
    assert.deepEqual(started, ['y', 'z', 'z2', 'x']);
    assert.equal(cache.inspect().activeLeaseCount, 5);
    assert.equal(cache.inspect().deduplicatedLoads, 2);
    root.dispose();
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});

it('allows immediate re-acquisition after all queued waiters leave', async () => {
    const { cache, started } = fixture();
    const first = new Scope(),
        next = new Scope();
    const abandoned = cache.acquire(key('shared'), first);
    first.dispose();
    const task = cache.acquire(key('shared'), next);
    await assert.rejects(abandoned, { code: 'FORGE_SCOPE_DISPOSED' });
    const lease = await task;
    assert.equal(cache.getSync(key('shared')), lease.asset);
    assert.deepEqual(started, ['shared']);
    next.dispose();
    cache.dispose();
});

it('keeps peak concurrency bounded and scopes balanced across 2,000 acquisitions', async () => {
    const root = new Scope();
    const { cache, started, released, peak } = fixture(3, 256);
    for (let round = 0; round < 100; round++) {
        const scope = root.child('stress');
        await cache.preload(
            Array.from({ length: 20 }, (_, i) => key(String(i % 10))),
            scope,
        );
        assert.equal(cache.inspect().activeLeaseCount, 20);
        assert.equal(cache.inspect().residentBytes, 1280);
        assert.equal(cache.inspectBundles()[0].activeLeases, 20);
        scope.dispose();
        assert.equal(cache.inspect().lruBytes, 256);
        assert.equal(cache.inspect().activeLeaseCount, 0);
        assert.equal(root.inspect().children.length, 0);
        assert.equal(root.inFlightCount, 0);
    }
    assert.equal(peak(), 3);
    assert.equal(cache.inspect().runningCount, 0);
    assert.equal(cache.inspect().queuedCount, 0);
    cache.onLowMemory();
    assert.deepEqual(cache.inspectBundles(), []);
    assert.equal(started.length, released.length);
    root.dispose();
    cache.dispose();
});

it('selects device budgets with explicit overrides and rejects invalid concurrency', () => {
    assert.equal(createResourcePolicy().tier, 'medium');
    assert.equal(createResourcePolicy({ hardware: { ramMb: 1024 } }).cacheOptions.maxConcurrentLoads, 2);
    assert.equal(
        createResourcePolicy({ tier: 'high', hardware: { ramMb: 1024 } }).cacheOptions.maxLruBytes,
        64 * 1024 * 1024,
    );
    const overridden = createResourcePolicy({ tier: 'low', maxLruBytes: 0, maxConcurrentLoads: 1 });
    assert.equal(overridden.cacheOptions.maxLruBytes, 0);
    assert.equal(overridden.cacheOptions.maxConcurrentLoads, 1);
    for (const n of [0, -1, 1.5, Infinity]) assert.throws(() => fixture(n), { code: 'FORGE_ASSET_CONFIG_INVALID' });
});

function frames() {
    const pending = new Set<() => void>();
    return {
        scheduleFrame(tick: () => void) {
            pending.add(tick);
            return () => {
                pending.delete(tick);
            };
        },
        advance() {
            for (const task of [...pending]) {
                pending.delete(task);
                task();
            }
        },
        count() {
            return pending.size;
        },
    };
}

it('prewarms one batch per frame, stops on warning, resumes explicitly and unhooks on disposal', async () => {
    const root = new Scope(),
        scheduler = frames();
    const { cache, started } = fixture();
    const memory = createResourcePolicy(scheduler).attach(root, cache);
    const keys = ['1', '2', '3', '4', '5'].map(key);
    const result = memory.prewarm(keys, root, 2);
    assert.equal(started.length, 0);
    scheduler.advance();
    await tick();
    assert.deepEqual(started, ['1', '2']);
    assert.equal(cache.inspect().activeLeaseCount, 0);
    scheduler.advance();
    await tick();
    assert.equal(memory.handleMemoryWarning('moderate').trimmedAssetCount, 2);
    assert.equal(await result, 4);
    assert.equal(scheduler.count(), 0);
    assert.equal(await memory.prewarm(keys, root), 0);
    memory.resumeWarmups();
    const final = memory.prewarm(keys.slice(-1), root);
    scheduler.advance();
    assert.equal(await final, 1);
    assert.equal(root.inspect().children.length, 0);
    const pending = memory.prewarm(keys, root);
    root.dispose();
    assert.equal(await pending, 0);
    assert.equal(scheduler.count(), 0);
    cache.dispose();
});

it('stops waiting on a running prewarm immediately, while the root still tracks late cleanup', async () => {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const scheduler = frames(),
        root = new Scope();
    const { cache, released } = fixture(1, 4096, () => waiting);
    const memory = createResourcePolicy(scheduler).attach(root, cache);
    const pending = memory.prewarm([key('late')], root);
    scheduler.advance();
    await tick();
    memory.handleMemoryWarning('critical');
    assert.equal(await pending, 0);
    assert.equal(root.inFlightCount, 1);
    finish();
    await root.whenSettled();
    assert.deepEqual(released, ['late']);
    root.dispose();
    cache.dispose();
});

it('drops queued work and evicts late prewarms on low memory while preserving live leases', async () => {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const scheduler = frames(),
        root = new Scope();
    const { cache, started, released } = fixture(1, 4096, () => waiting);
    const memory = createResourcePolicy(scheduler).attach(root, cache);
    const pending = memory.prewarm(['pin', 'idle', 'next'].map(key), root, 3);
    scheduler.advance();
    await tick();
    const lease = cache.acquire(key('pin'), root, 'critical');
    assert.equal(cache.inspect().queuedCount, 2);
    memory.handleMemoryWarning('low');
    assert.equal(cache.inspect().queuedCount, 0);
    finish();
    assert.equal(await pending, 0);
    assert(!(await lease).released);
    assert.deepEqual(started, ['pin']);
    assert.deepEqual(released, []);
    root.dispose();
    await cache.whenIdle();
    assert.deepEqual(released, ['pin']);
    assert.equal(cache.inspect().residentCount, 0);
    cache.dispose();
});

it('subscribes to mini game warnings once per owner, trims in levels and detaches stale callbacks', async () => {
    const root = new Scope();
    const { cache } = fixture();
    const reports: MemoryPressureLevel[] = [];
    let receive!: (event?: { level?: number }) => void,
        removed = false,
        ui = 0,
        bundles = 0;
    const subscribeMemoryWarning = miniGameMemoryWarnings({
        onMemoryWarning(callback) {
            receive = callback;
        },
        offMemoryWarning(callback) {
            assert.equal(callback, receive);
            removed = true;
        },
    });
    const governor = createResourcePolicy({
        subscribeMemoryWarning,
        onRelief: (report) => reports.push(report.level),
    }).attach(root, cache, {
        purgeIdlePool() {
            return ++ui;
        },
    });
    root.own(
        governor.registerUnusedBundleCollector(() => {
            bundles++;
            return ['demo'];
        }),
    );
    for (const id of ['1', '2']) (await cache.acquire(key(id), root)).release();
    receive({ level: 5 });
    assert.equal(cache.inspect().residentCount, 1);
    receive({ level: 10 });
    assert.equal(cache.inspect().residentCount, 0);
    receive();
    assert.deepEqual([ui, bundles], [2, 1]);
    root.dispose();
    assert(removed);
    receive({ level: 15 });
    assert.deepEqual(reports, ['moderate', 'low', 'critical']);
    assert.equal(miniGameMemoryWarnings({}), false);
    cache.dispose();
});

it('filters malformed native events and still reclaims assets after a pool failure', async () => {
    const root = new Scope(),
        { cache } = fixture();
    let receive!: (level: string) => void,
        detached = false;
    const subscribeMemoryWarning = nativeMemoryWarnings({
        addNativeEventListener(name, listener) {
            assert.equal(name, 'forge.memoryWarning');
            receive = listener;
        },
        removeNativeEventListener(name, listener) {
            assert.equal(name, 'forge.memoryWarning');
            assert.equal(listener, receive);
            detached = true;
        },
    });
    const governor = createResourcePolicy({ subscribeMemoryWarning }).attach(root, cache);
    receive('invalid');
    assert(!governor.areWarmupsHalted);
    receive('low');
    assert(governor.areWarmupsHalted);
    (await cache.acquire(key('1'), root)).release();
    let collected = false;
    governor.registerPoolTrimmer(() => {
        throw Error('pool unavailable');
    });
    governor.registerUnusedBundleCollector(() => {
        collected = true;
        return [];
    });
    assert.throws(() => governor.handleMemoryWarning('critical'), { code: 'FORGE_LOW_MEMORY_FAILED' });
    assert.equal(cache.inspect().residentCount, 0);
    assert(collected);
    root.dispose();
    assert(detached);
    cache.dispose();
});
