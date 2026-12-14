import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetKey, type AssetTypeMap } from '@forge/contracts';
import { ForgeError, Scope } from '@forge/core';
import { AssetCache } from '@forge/runtime';

const key = (id: string) => defineAssetKey(id, 'pack', id, 'JsonAsset');
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const timeout = { code: 'FORGE_ASSET_LOAD_TIMEOUT' };

it('releases a chain of 4096 dependent assets in parent-first order without growing the stack', async () => {
    const owner = new Scope();
    const released: number[] = [];
    const cache = owner.own(
        new AssetCache(
            {
                dependencies(asset) {
                    const i = Number(asset.id.slice(1));
                    return i ? [key('k' + (i - 1))] : [];
                },
                async load<K extends AssetKind>() {
                    return { asset: {} as AssetTypeMap[K] };
                },
                release(asset) {
                    released.push(Number(asset.id.slice(1)));
                },
            },
            { maxLruBytes: 0 },
        ),
    );
    (await cache.acquire(key('k4095'), owner)).release();
    assert.deepEqual(
        released,
        Array.from({ length: 4096 }, (_, i) => 4095 - i),
    );
    assert.equal(cache.inspect().activeLeaseCount, 0);
    assert.equal(cache.inspect().residentCount, 0);
    owner.dispose();
});
function gate() {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
        finish = resolve;
    });
    return { waiting, finish };
}

function idle(cache: AssetCache) {
    const stats = cache.inspect();
    assert.equal(stats.runningCount, 0);
    assert.equal(stats.queuedCount, 0);
    assert.equal(stats.inFlightCount, 0);
}

it('drains 5000 synchronous driver errors without recursive scheduling and still admits a later success', async () => {
    const owner = new Scope();
    let started = 0;
    const failure = Error('unsupported');
    const cache = new AssetCache(
        {
            load<K extends AssetKind>(entry: AssetKey<K>) {
                started++;
                if (entry.id !== 'ok') throw failure;
                return Promise.resolve({ asset: {} as AssetTypeMap[K] });
            },
            release() {},
        },
        { maxConcurrentLoads: 1 },
    );
    const results = await Promise.allSettled(
        Array.from({ length: 5000 }, (_, i) => cache.acquire(key('bad' + i), owner)),
    );
    assert.equal(started, 5000);
    assert.ok(results.every((result) => result.status === 'rejected' && result.reason === failure));
    await cache.whenIdle();
    idle(cache);
    assert.equal(owner.inspect().cleanupCount, 0);
    assert.deepEqual(cache.inspectResources(), []);
    const lease = await cache.acquire(key('ok'), owner);
    assert.equal(lease.released, false);
    idle(cache);
    owner.dispose();
    cache.dispose();
});

it('does not resolve dependencies or dispatch child requests once the parent has expired', async (t) => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    for (const delay of ['before', 'during']) {
        time = 0;
        const owner = new Scope();
        const declarations: string[] = [];
        const started: string[] = [];
        const cache = new AssetCache(
            {
                dependencies(entry) {
                    declarations.push(entry.id);
                    time = 200;
                    return entry.id === 'parent' ? [key('child')] : [];
                },
                async load<K extends AssetKind>(entry: AssetKey<K>) {
                    started.push(entry.id);
                    return { asset: {} as AssetTypeMap[K] };
                },
                release() {},
            },
            { loadTimeoutMs: 100 },
        );
        const request = cache.acquire(key('parent'), owner);
        if (delay === 'before') time = 200;
        await assert.rejects(request, timeout);
        await cache.whenIdle();
        assert.deepEqual(declarations, delay === 'before' ? [] : ['parent']);
        assert.deepEqual(started, []);
        assert.deepEqual(cache.inspectResources(), []);
        idle(cache);
        owner.dispose();
        cache.dispose();
    }
});

it('gives an overdue timeout precedence over backend or dependency errors while preserving the cause', async (t) => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    for (const phase of ['declare', 'load', 'sync', 'child']) {
        for (const overdue of [false, true]) {
            time = 0;
            const failure = Error('backend failure');
            const fail = (): never => {
                time = overdue ? 120 : 80;
                throw failure;
            };
            const owner = new Scope();
            const cache = new AssetCache(
                {
                    dependencies(entry) {
                        if (phase === 'declare') fail();
                        return phase === 'child' && entry.id === 'parent' ? [key('child')] : [];
                    },
                    load() {
                        if (phase === 'sync') return fail();
                        return Promise.resolve().then(fail);
                    },
                    release() {},
                },
                { loadTimeoutMs: 100 },
            );
            const request = cache.acquire(key('parent'), owner);
            if (phase === 'child') time = 60; // The child is still within its own budget.
            await assert.rejects(request, (error: unknown) => {
                if (!overdue) return error === failure;
                assert.ok(error instanceof ForgeError);
                assert.equal(error.code, timeout.code);
                assert.equal(error.details?.id, 'parent');
                assert.equal(error.details?.cause, failure);
                assert.equal(error.details?.phase, phase === 'load' || phase === 'sync' ? 'loading' : 'dependencies');
                return true;
            });
            await cache.whenIdle();
            idle(cache);
            assert.deepEqual(cache.inspectResources(), []);
            owner.dispose();
            cache.dispose();
        }
    }
});

it('drops an expired parent before starting its younger queued child, preserving independent waiters', async (t) => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    for (const shared of [false, true]) {
        time = 0;
        const owner = new Scope();
        const started: string[] = [];
        const released: string[] = [];
        const blocked = gate();
        const cache = new AssetCache(
            {
                dependencies: (entry) => (entry.id === 'parent' ? [key('child')] : []),
                async load<K extends AssetKind>(entry: AssetKey<K>) {
                    started.push(entry.id);
                    if (entry.id === 'block') await blocked.waiting;
                    return { asset: {} as AssetTypeMap[K] };
                },
                release: (entry) => {
                    released.push(entry.id);
                },
            },
            { maxConcurrentLoads: 1, loadTimeoutMs: 100, maxLruBytes: 0 },
        );
        const blocker = assert.rejects(cache.acquire(key('block'), owner), timeout);
        await tick();
        const parent = assert.rejects(cache.acquire(key('parent'), owner), timeout);
        time = 60;
        await tick();
        const child = shared ? cache.acquire(key('child'), owner) : null;
        time = 120;
        blocked.finish();
        await Promise.all([blocker, parent, child]);
        await cache.whenIdle();
        assert.deepEqual(started, shared ? ['block', 'child'] : ['block']);
        assert.deepEqual(released, ['block']);
        owner.dispose();
        assert.deepEqual(released, started);
        idle(cache);
        assert.deepEqual(cache.inspectResources(), []);
        cache.dispose();
    }
});

it('releases an in-flight dependency after parent timeout without revoking an independent lease', async (t) => {
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    for (const shared of [false, true]) {
        time = 0;
        const owner = new Scope();
        const released: string[] = [];
        const blocked = gate();
        const cache = new AssetCache(
            {
                dependencies: (entry) => (entry.id === 'parent' ? [key('child')] : []),
                async load<K extends AssetKind>(entry: AssetKey<K>) {
                    if (entry.id === 'child') await blocked.waiting;
                    return { asset: {} as AssetTypeMap[K] };
                },
                release: (entry) => {
                    released.push(entry.id);
                },
            },
            { maxConcurrentLoads: 2, loadTimeoutMs: 100 },
        );
        const parent = assert.rejects(cache.acquire(key('parent'), owner), timeout);
        time = 60;
        await tick();
        const child = shared ? cache.acquire(key('child'), owner) : null;
        time = 120;
        await cache.acquire(key('other'), owner);
        await parent;
        assert.equal(cache.inspect().runningCount, 1);
        assert.deepEqual(released, []);
        blocked.finish();
        const lease = await child;
        await cache.whenIdle();
        await tick();
        assert.deepEqual(released, shared ? [] : ['child']);
        if (lease) assert.equal(lease.released, false);
        idle(cache);
        owner.dispose();
        cache.dispose();
        assert.deepEqual(released.sort(), ['child', 'other']);
    }
});

it('propagates promotions and demotions down waiting dependency chains without changing another waiter', async () => {
    for (const mode of ['promote', 'demote', 'shared']) {
        const owner = new Scope();
        const focus = owner.child('focus');
        const started: string[] = [];
        const blocked = gate();
        const cache = new AssetCache(
            {
                dependencies(entry) {
                    if (entry.id === 'parent') return [key('middle')];
                    return entry.id === 'middle' ? [key('leaf')] : [];
                },
                async load<K extends AssetKind>(entry: AssetKey<K>) {
                    started.push(entry.id);
                    if (entry.id === 'block') await blocked.waiting;
                    return { asset: {} as AssetTypeMap[K] };
                },
                release() {},
            },
            { maxConcurrentLoads: 1 },
        );
        const blocker = cache.acquire(key('block'), owner);
        await tick();
        const normal = cache.acquire(key('normal'), owner);
        const parent = cache.acquire(key('parent'), owner, 'background');
        await tick();
        assert.equal(cache.inspect().queuedCount, 4);
        const critical = cache.acquire(key('parent'), focus, 'critical');
        const shared = mode === 'shared' ? cache.acquire(key('leaf'), owner, 'critical') : null;
        if (mode !== 'promote') focus.dispose();
        blocked.finish();
        await Promise.all([
            blocker,
            normal,
            parent,
            shared,
            mode === 'promote' ? critical : assert.rejects(critical, { code: 'FORGE_SCOPE_DISPOSED' }),
        ]);
        assert.equal(started[1], mode === 'demote' ? 'normal' : 'leaf');
        assert.equal(started.length, 5);
        idle(cache);
        owner.dispose();
        cache.dispose();
    }
});
