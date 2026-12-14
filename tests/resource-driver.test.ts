import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { Scope } from '@forge/core';
import { AssetCache, createResourcePolicy } from '@forge/runtime';

const key = (id: string) => defineAssetKey(id, 'pack', id, 'JsonAsset');
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate() {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
        finish = resolve;
    });
    return { waiting, finish };
}

function graph(
    edges: Record<string, string[]>,
    budget = 4096,
    beforeLoad?: (id: string) => Promise<void>,
    loadTimeoutMs?: number,
) {
    const started: string[] = [],
        released: string[] = [];
    const values = new Map<string, object>();
    const cache = new AssetCache(
        {
            dependencies(entry) {
                return (edges[entry.id] ?? []).map(key);
            },
            async load<K extends AssetKind>(entry: AssetKey<K>, dependencies: readonly unknown[]) {
                const { id } = entry;
                started.push(id);
                await beforeLoad?.(id);
                assert.deepEqual(
                    dependencies,
                    (edges[id] ?? []).map((child) => values.get(child)),
                );
                const asset = { id };
                values.set(id, asset);
                return { asset: asset as unknown as AssetTypeMap[K], byteSize: 16 };
            },
            release(entry) {
                for (const child of edges[entry.id] ?? [])
                    assert.ok(values.has(child), 'dependency must survive the parent');
                assert.ok(values.delete(entry.id));
                released.push(entry.id);
            },
        },
        createResourcePolicy({ maxConcurrentLoads: 1, maxLruBytes: budget, loadTimeoutMs }).cacheOptions,
    );
    return { cache, started, released, values };
}

it('loads a diamond through one slot and holds shared dependencies until the last physical release', async () => {
    const { cache, started, released, values } = graph({ root: ['left', 'right'], left: ['leaf'], right: ['leaf'] });
    const owner = new Scope();
    const parent = cache.acquire(key('root'), owner);
    const joined = cache.acquire(key('root'), owner, 'critical');
    const leaf = await cache.acquire(key('leaf'), owner);
    const first = await parent;
    assert.equal(first.asset, (await joined).asset);
    assert.equal(leaf.asset, values.get('leaf'));
    assert.deepEqual(started, ['leaf', 'left', 'right', 'root']);
    assert.equal(cache.inspect().residentBytes, 64);
    owner.dispose();
    assert.equal(cache.getSync(key('root')), first.asset);
    assert.deepEqual(released, []);
    cache.onLowMemory();
    assert.equal(released[0], 'root');
    assert.equal(released.at(-1), 'leaf');
    assert.equal(values.size, 0);
    assert.equal(cache.inspect().activeLeaseCount, 0);
    assert.equal(cache.inspect().residentBytes, 0);
    cache.dispose();
});

it('includes retained dependency bytes in the idle budget and never evicts an external lease', async () => {
    const { cache, values } = graph({ outer: ['inner'] }, 24);
    const owner = new Scope();
    const held = await cache.acquire(key('inner'), owner);
    (await cache.acquire(key('outer'), owner)).release();
    assert.deepEqual([...values.keys()], ['inner']);
    cache.onLowMemory();
    assert.equal(cache.getSync(key('inner')), held.asset);
    owner.dispose();
    assert.ok(cache.inspect().lruBytes <= 24);
    cache.dispose();
    assert.equal(values.size, 0);
});

it('rejects self and cross-request cycles before running any backend loads and permits a corrected retry', async () => {
    for (const targets of [['a'], ['a', 'b', 'c']]) {
        const edges: Record<string, string[]> = targets.length === 1 ? { a: ['a'] } : { a: ['b'], b: ['c'], c: ['a'] };
        const { cache, started } = graph(edges);
        const owner = new Scope();
        await Promise.all(
            targets.map((id) =>
                assert.rejects(cache.acquire(key(id), owner), {
                    code: 'FORGE_ASSET_DEPENDENCY_CYCLE',
                    details:
                        targets.length === 1
                            ? { id: 'a', cycle: ['a', 'a'] }
                            : { id: 'c', cycle: ['c', 'a', 'b', 'c'] },
                }),
            ),
        );
        await cache.whenIdle();
        assert.deepEqual(started, []);
        assert.equal(cache.inspect().queuedCount, 0);
        assert.equal(cache.inspect().inFlightCount, 0);
        edges['a'] = [];
        await cache.acquire(key('a'), owner);
        assert.deepEqual(started, ['a']);
        owner.dispose();
        cache.dispose();
    }
});

it('rejects a driver reentering the same queue synchronously and accepts external waiters during an async load', async () => {
    const owner = new Scope();
    const { waiting, finish } = gate();
    const started: string[] = [];
    const cache: AssetCache = new AssetCache(
        {
            async load<K extends AssetKind>(entry: AssetKey<K>) {
                started.push(entry.id);
                if (entry.id === 'reenter') await cache.acquire(key('never'), owner);
                if (entry.id === 'first') await waiting;
                return { asset: {} as AssetTypeMap[K] };
            },
            release() {},
        },
        { maxConcurrentLoads: 1 },
    );
    await assert.rejects(cache.acquire(key('reenter'), owner), { code: 'FORGE_ASSET_DRIVER_REENTRY' });
    const first = cache.acquire(key('first'), owner);
    await tick();
    const joined = cache.acquire(key('first'), owner);
    const another = cache.acquire(key('next'), owner);
    assert.equal(cache.inspect().runningCount, 1);
    assert.equal(cache.inspect().queuedCount, 1);
    finish();
    const [a, b] = await Promise.all([first, joined, another]);
    assert.equal(a.asset, b.asset);
    assert.deepEqual(started, ['reenter', 'first', 'next']);
    owner.dispose();
    cache.dispose();
});

it('does not enter dependency planning after a queued cache or owner was closed', async () => {
    for (const closeCache of [true, false]) {
        const owner = new Scope();
        let planned = 0;
        const cache = new AssetCache({
            dependencies() {
                planned++;
                return [];
            },
            async load() {
                throw Error('unexpected load');
            },
            release() {},
        });
        const request = cache.acquire(key('parent'), owner);
        if (closeCache) cache.dispose();
        else owner.dispose();
        await assert.rejects(request, { code: closeCache ? 'FORGE_ASSET_CACHE_DISPOSED' : 'FORGE_SCOPE_DISPOSED' });
        assert.equal(planned, 0);
        owner.dispose();
        cache.dispose();
    }
});

it('returns dependencies on a parent load failure or a failed sibling and leaves no blocked requests', async () => {
    for (const failed of ['root', 'bad']) {
        const { cache, values } = graph({ root: ['ok', 'bad'] }, 0, async (id) => {
            if (id === failed) throw Error('unavailable');
        });
        const owner = new Scope();
        await assert.rejects(cache.acquire(key('root'), owner), /unavailable/);
        await cache.whenIdle();
        assert.equal(cache.inspect().inFlightCount, 0);
        assert.equal(cache.inspect().activeLeaseCount, 0);
        assert.equal(values.size, 0);
        owner.dispose();
        cache.dispose();
    }
});

it('trims a complete dependency chain without parking a new idle child during the same pass', async () => {
    for (const level of ['manual', 'moderate', 'low', 'critical'] as const) {
        const { cache, released } = graph({ parent: ['atlas'], atlas: ['texture'], texture: ['image'] });
        const owner = new Scope();
        const governor = createResourcePolicy().attach(owner, cache);
        (await cache.acquire(key('parent'), owner)).release();
        assert.equal(cache.inspect().lruCount, 1);
        assert.equal(cache.inspect().residentBytes, 64);
        const count = level === 'manual' ? cache.trimLru(0) : governor.handleMemoryWarning(level).trimmedAssetCount;
        assert.equal(count, 4);
        assert.deepEqual(released, ['parent', 'atlas', 'texture', 'image']);
        assert.equal(cache.inspect().residentCount, 0);
        assert.equal(cache.inspect().activeLeaseCount, 0);
        owner.dispose();
        cache.dispose();
    }
});

it('cancels queued dependency groups and releases late background results at all memory levels', async () => {
    for (const level of ['moderate', 'low', 'critical'] as const) {
        for (const nested of [false, true]) {
            const { waiting, finish } = gate();
            const { cache, started, released } = graph(
                nested ? { preload: ['set'], set: ['first', 'second'] } : {},
                4096,
                () => waiting,
            );
            const owner = new Scope();
            const governor = createResourcePolicy({
                scheduleFrame(tick) {
                    tick();
                    return () => {};
                },
            }).attach(owner, cache);
            const pending = governor.prewarm([key('preload')], owner);
            await tick();
            assert.equal(cache.inspect().runningCount, 1);
            governor.handleMemoryWarning(level);
            assert.equal(await pending, 0);
            assert.equal(cache.inspect().queuedCount, 0);
            await tick();
            assert.equal(owner.inFlightCount, 1);
            finish();
            await owner.whenSettled();
            assert.deepEqual(started, [nested ? 'first' : 'preload']);
            assert.deepEqual(released, started);
            await cache.whenIdle();
            assert.equal(cache.inspect().residentCount, 0);
            owner.dispose();
            cache.dispose();
        }
    }
});

it('independent peak samples begin at current residency and freeze on disposal', async () => {
    const { cache } = graph({}, 0);
    const root = new Scope(),
        a = root.child('a'),
        b = root.child('b');
    await Promise.all(['1', '2', '3'].map(async (id) => cache.acquire(key(id), a)));
    a.dispose();
    assert.equal(cache.inspect().peakBytes, 48);
    const measureA = root.child('measure-a');
    const peakA = cache.trackResidentPeak(measureA);
    assert.equal(peakA(), 0);
    await cache.acquire(key('1'), b);
    const peakB = cache.trackResidentPeak(b);
    assert.deepEqual([peakA(), peakB()], [16, 16]);
    measureA.dispose();
    await cache.acquire(key('2'), b);
    assert.deepEqual([peakA(), peakB()], [16, 32]);
    root.dispose();
    cache.dispose();
    assert.deepEqual([peakA(), peakB()], [16, 32]);
});

it('bounds dynamic-key history while preserving recent conflicts, reload statistics and the fallback byte estimate', async () => {
    const root = new Scope();
    const cache = new AssetCache(
        {
            async load<K extends AssetKind>() {
                return { asset: {} as AssetTypeMap[K] };
            },
            release() {},
        },
        { maxLruBytes: 0, defaultAssetBytes: 1234 },
    );
    for (let i = 0; i < 512; i++) (await cache.acquire(key(String(i)), root)).release();
    assert.equal(cache.inspect().residentCount, 0);
    assert.equal(cache.inspect().peakBytes, 1234);
    const conflict = (id: string) => ({ ...key(id), path: 'other' });
    assert.throws(() => cache.getSync(conflict('511')), { code: 'FORGE_ASSET_KEY_CONFLICT' });
    assert.throws(() => cache.getSync(conflict('256')), { code: 'FORGE_ASSET_KEY_CONFLICT' });
    assert.equal(cache.getSync(conflict('255')), undefined);
    await cache.acquire(key('0'), root);
    assert.equal(cache.inspect().reloadsAfterEviction, 0);
    await cache.acquire(key('511'), root);
    assert.equal(cache.inspect().reloadsAfterEviction, 1);
    root.dispose();
    cache.dispose();
});

it(
    'bounds same-key and cross-key driver recursion after await and allows a corrected retry',
    { timeout: 5000 },
    async () => {
        for (const dependency of ['parent', 'child']) {
            const owner = new Scope('driver');
            let recursive = true;
            const started: string[] = [];
            const cache: AssetCache = new AssetCache(
                {
                    async load<K extends AssetKind>(entry: AssetKey<K>) {
                        started.push(entry.id);
                        await Promise.resolve();
                        if (recursive) await cache.acquire(key(dependency), owner);
                        return { asset: {} as AssetTypeMap[K] };
                    },
                    release() {},
                },
                { maxConcurrentLoads: 1, loadTimeoutMs: 125 },
            );
            const results = await Promise.allSettled([
                cache.acquire(key('parent'), owner),
                cache.acquire(key('parent'), owner),
            ]);
            for (const result of results) {
                assert.equal(result.status, 'rejected');
                assert.equal(result.reason.code, 'FORGE_ASSET_LOAD_TIMEOUT');
                assert.equal(result.reason.details.phase, 'loading');
                assert.equal(result.reason.details.timeoutMs, 125);
                assert.deepEqual(result.reason.details.running, ['parent']);
            }
            await cache.whenIdle();
            await owner.whenSettled();
            await tick();
            assert.deepEqual(started, ['parent']);
            assert.deepEqual(cache.inspectResources(), []);
            assert.equal(owner.inspect().cleanupCount, 0);
            recursive = false;
            await cache.acquire(key('parent'), owner);
            owner.dispose();
            cache.dispose();
        }
    },
);

it(
    'keeps a timed out physical slot and its dependencies until the host actually returns',
    { timeout: 5000 },
    async () => {
        for (const fails of [false, true]) {
            const entered = gate(),
                blocked = gate();
            const { cache, started, released } = graph(
                { parent: ['dep'] },
                0,
                async (id) => {
                    if (id !== 'parent') return;
                    entered.finish();
                    await blocked.waiting;
                    if (fails) throw Error('late failure');
                },
                125,
            );
            const owner = new Scope('screen');
            const timeout = { code: 'FORGE_ASSET_LOAD_TIMEOUT' };
            const parent = assert.rejects(cache.acquire(key('parent'), owner), timeout);
            await entered.waiting;
            await parent;
            const [resource, dependency] = cache.inspectResources();
            assert.equal(resource.state, 'timed-out');
            assert.deepEqual(resource.dependencies, ['dep']);
            assert.deepEqual(resource.owners, []);
            assert.equal(dependency.owners[0].label, 'asset-dependencies:parent');
            await assert.rejects(cache.acquire(key('parent'), owner), timeout);
            await assert.rejects(cache.acquire(key('queued'), owner), timeout);
            await cache.whenIdle();
            assert.equal(cache.inspect().runningCount, 1);
            assert.equal(cache.inspect().queuedCount, 0);
            assert.deepEqual(started, ['dep', 'parent']);
            assert.deepEqual(released, []);
            blocked.finish();
            await tick();
            assert.deepEqual(released, fails ? ['dep'] : ['parent', 'dep']);
            assert.equal(cache.inspect().runningCount, 0);
            assert.deepEqual(cache.inspectResources(), []);
            await cache.acquire(key('queued'), owner);
            owner.dispose();
            cache.dispose();
        }
    },
);

it(
    'rejects a stalled load on shutdown and releases a result that arrives after cache disposal',
    { timeout: 5000 },
    async () => {
        const owner = new Scope('late'),
            entered = gate(),
            blocked = gate();
        const { cache, released } = graph({}, 4096, () => {
            entered.finish();
            return blocked.waiting;
        });
        const pending = assert.rejects(cache.acquire(key('asset'), owner), { code: 'FORGE_ASSET_CACHE_DISPOSED' });
        await entered.waiting;
        owner.own(cache);
        owner.dispose();
        await pending;
        await cache.whenIdle();
        assert.deepEqual(cache.inspectResources(), []);
        blocked.finish();
        await tick();
        assert.deepEqual(released, ['asset']);
        assert.equal(cache.inspect().runningCount, 0);
    },
);

it('serializes only live scope ownership, dependency edges, load phase, byte size and timings', async () => {
    const a = new Scope('a'),
        b = new Scope('b'),
        blocked = gate();
    const { cache, values } = graph({ parent: ['leaf'] }, 4096, () => blocked.waiting);
    const first = cache.acquire(key('parent'), a);
    const second = cache.acquire(key('parent'), a);
    const cancelled = assert.rejects(cache.acquire(key('parent'), b), { code: 'FORGE_SCOPE_DISPOSED' });
    await tick();
    const later = cache.acquire(key('later'), a);
    await tick();
    const pending = cache.inspectResources();
    assert.deepEqual(
        pending.map((item) => item.state),
        ['dependencies', 'loading', 'queued'],
    );
    assert.deepEqual(pending[0].owners, [
        { id: a.id, label: 'a', leases: 0, waiters: 2 },
        { id: b.id, label: 'b', leases: 0, waiters: 1 },
    ]);
    b.dispose();
    assert.equal(cache.inspectResources()[0].waiters, 2);
    blocked.finish();
    const [lease] = await Promise.all([first, second, later, cancelled]);
    assert.equal(pending[0].waiters, 3);
    Object.assign(values.get('parent')!, { self: values.get('parent') });
    const sync = cache.acquireSync(key('parent'), a)!;
    const live = cache.inspectResources();
    assert.deepEqual(live, JSON.parse(JSON.stringify(live)));
    assert.equal(live[0].state, 'leased');
    assert.ok(live[0].elapsedMs >= pending[0].elapsedMs);
    assert.deepEqual(live[0].owners, [{ id: a.id, label: 'a', leases: 3, waiters: 0 }]);
    assert.equal(live[0].byteSize, 16);
    lease.release();
    sync.release();
    assert.equal(cache.inspectResources()[0].activeLeases, 1);
    a.dispose();
    const idle = cache.inspectResources()[0];
    assert.equal(idle.state, 'idle');
    assert.equal(idle.elapsedMs, live[0].elapsedMs);
    assert.deepEqual(idle.owners, []);
    cache.dispose();
    assert.deepEqual(cache.inspectResources(), []);
});

it('rejects timeout values outside the host timer range', () => {
    for (const ms of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
        assert.throws(() => graph({}, 4096, undefined, ms), { code: 'FORGE_ASSET_CONFIG_INVALID' });
    }
});

it('checks deadlines after host suspension before admitting a queued request or publishing an overdue result', async (t) => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    const owner = new Scope();
    const { cache, started, released } = graph(
        {},
        4096,
        async () => {
            time += 200;
        },
        100,
    );
    const outcomes = await Promise.allSettled([
        cache.acquire(key('first'), owner),
        cache.acquire(key('second'), owner),
    ]);
    for (const [index, outcome] of outcomes.entries()) {
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason.code, 'FORGE_ASSET_LOAD_TIMEOUT');
        assert.equal(outcome.reason.details.phase, index === 0 ? 'loading' : 'queued');
    }
    await cache.whenIdle();
    assert.deepEqual(cache.inspectResources(), []);
    assert.deepEqual(started, ['first']);
    assert.deepEqual(released, ['first']);
    owner.dispose();
    cache.dispose();
});
