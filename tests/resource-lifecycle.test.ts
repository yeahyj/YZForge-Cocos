import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { Scope, SystemClockDriver } from '@forge/core';
import {
    AssetCache,
    AudioEngine,
    NodePool,
    createNativeAudioBackend,
    createMiniGameAudioBackend,
    type NativeVoiceChannel,
    type MiniGameInnerAudioContext,
} from '@forge/runtime';
import { createMemoryNodeHost } from './helpers/memory-node-host';

const clip = defineAssetKey('clip', 'bundle', 'clip', 'AudioClip');
const other = defineAssetKey('second', 'bundle', 'second', 'AudioClip');
const payload = <K extends AssetKind>(byteSize = 1) => ({ asset: {} as AssetTypeMap[K], byteSize });

it('disposal before a queued cold load rejects every joiner without entering the driver', async () => {
    const owner = new Scope();
    let loads = 0;
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            loads++;
            return payload<K>();
        },
        release() {},
    });
    const pending = [assets.acquire(clip, owner), assets.acquire(clip, owner)];
    assets.dispose();
    await Promise.all(pending.map((task) => assert.rejects(task, { code: 'FORGE_ASSET_CACHE_DISPOSED' })));
    await assets.whenIdle();
    assert.deepEqual([loads, assets.inspect().residentCount, assets.inspect().inFlightCount], [0, 0, 0]);
    owner.dispose();
});

it('a synchronous driver failure rejects every joiner and leaves a retryable idle cache', async () => {
    let calls = 0;
    const assets = new AssetCache({
        load<K extends AssetKind>() {
            if (++calls === 1) throw Error('sync failure');
            return Promise.resolve(payload<K>());
        },
        release() {},
    });
    const owner = new Scope();
    const first = assets.acquire(clip, owner);
    const joined = assets.acquire(clip, owner);
    await Promise.all([assert.rejects(first, /sync failure/), assert.rejects(joined, /sync failure/)]);
    await assets.whenIdle();
    await assets.acquire(clip, owner);
    assert.equal(calls, 2);
    assert.equal(assets.inspect().deduplicatedLoads, 1);
    owner.dispose();
    assets.dispose();
});

it('failed batch preloads release successful siblings without closing the caller', async () => {
    const owner = new Scope();
    const assets = new AssetCache({
        async load<K extends AssetKind>(key: { id: string }) {
            if (key.id === other.id) throw Error('no audio');
            return payload<K>();
        },
        release() {},
    });
    await assert.rejects(assets.preload([clip, other], owner), /no audio/);
    await owner.whenSettled();
    assert.equal(owner.disposed, false);
    assert.equal(owner.inspect().children.length, 0);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    owner.dispose();
    assets.dispose();
});

it('low memory drains zero-byte entries and keeps cleaning after host errors', async () => {
    const released: string[] = [];
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            return payload<K>(0);
        },
        release(key) {
            released.push(key.id);
            if (key === clip) throw Error('release error');
        },
    });
    const owner = new Scope();
    await assets.preload([clip, other], owner);
    owner.dispose();
    assets.onLowMemorySubscribe(() => {
        throw Error('bad listener');
    });
    let called = false;
    assets.onLowMemorySubscribe(() => {
        called = true;
    });
    assert.throws(() => assets.onLowMemory());
    assert.equal(called, true);
    assert.deepEqual(released, [other.id, clip.id]);
    assert.deepEqual([assets.inspect().lruCount, assets.inspect().residentCount], [0, 0]);
    assets.dispose();
});

it('a stale owner cleanup cannot return a freshly reborrowed node even during disposal', () => {
    const host = createMemoryNodeHost();
    const pool = new NodePool(host, () => host.createNode('cell'));
    const old = new Scope();
    const fresh = new Scope();
    const node = pool.acquire(old);
    old.onDispose(() => {
        pool.release(node);
        assert.equal(pool.acquire(fresh), node);
    });
    old.dispose();
    assert.equal(pool.availableCount, 0);
    fresh.dispose();
    assert.equal(pool.availableCount, 1);
    pool.dispose();
});

it('a throwing reuse or park callback destroys the unsafe node exactly once', () => {
    for (const prepare of [false, true]) {
        const host = createMemoryNodeHost();
        const node = host.createNode('cell');
        const fail = () => {
            throw Error('callback');
        };
        const pool = new NodePool(host, () => node, prepare ? { onPrepareReuse: fail } : { onParkNode: fail });
        assert.throws(() => pool.release(pool.acquire()), /callback/);
        assert.equal(node.destroyed, true);
        assert.equal(pool.availableCount, 0);
        pool.dispose();
    }
});

function channel(overrides: Partial<NativeVoiceChannel>): NativeVoiceChannel {
    return { play() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, ...overrides };
}

it('warm and cold BGM stop the channel before releasing the clip on owner disposal', async () => {
    for (const warm of [false, true]) {
        const events: string[] = [];
        const owner = new Scope();
        const assets = new AssetCache(
            {
                async load<K extends AssetKind>() {
                    return payload<K>();
                },
                release() {
                    events.push('release');
                },
            },
            { maxLruBytes: 0 },
        );
        const backend = createNativeAudioBackend({
            createChannel: () =>
                channel({
                    stop() {
                        events.push('stop');
                    },
                }),
        });
        const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
        const preload = warm ? await assets.acquire(clip, owner) : null;
        engine.bgm(clip, { owner });
        preload?.release();
        await owner.whenSettled();
        assert.equal(engine.inspect().bgmPlaying, true);
        owner.dispose();
        assert.deepEqual(events, ['stop', 'release']);
        engine.dispose();
        assets.dispose();
    }
});

it('native playback failures cannot exhaust a single voice pool or leak its leases', async () => {
    let fail = true;
    const owner = new Scope();
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            return payload<K>();
        },
        release() {},
    });
    const backend = createNativeAudioBackend({
        maxSfxVoices: 1,
        createChannel: () =>
            channel({
                play() {
                    if (fail) throw Error('play failed');
                },
                stop() {
                    if (!fail) throw Error('stop failed');
                },
            }),
    });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    (await assets.acquire(clip, owner)).release();
    assert.throws(() => engine.sfx(clip, { priority: 2 }), /play failed/);
    fail = false;
    const ticket = engine.sfx(clip);
    assert.equal(ticket.status, 'playing');
    assert.throws(() => ticket.stop(), /stop failed/);
    assert.equal(engine.inspect().activeSfxCount, 0);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    engine.dispose();
    owner.dispose();
    assets.dispose();
});

it('mini-game playback never recycles a context with unremovable listeners', async () => {
    const { assets, owner } = await warmClip();
    let destroyed = 0;
    const context = miniContext({
        destroy() {
            destroyed++;
        },
    });
    const backend = createMiniGameAudioBackend({ host: { createInnerAudioContext: () => context } });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    engine.sfx(clip).stop();
    assert.equal(destroyed, 1);
    engine.dispose();
    owner.dispose();
    assets.dispose();
});

async function warmClip() {
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            return payload<K>();
        },
        release() {},
    });
    const owner = new Scope();
    (await assets.acquire(clip, owner)).release();
    return { assets, owner };
}

for (const method of ['setVolume', 'setMuted'] as const) {
    it(`${method} retries the same value after a host error without blocking other voices`, async () => {
        const { assets, owner } = await warmClip();
        const volumes = [1, 1, 1];
        let calls = 0;
        const backend = createNativeAudioBackend({
            warmupVoices: 0,
            createChannel: (role, index) =>
                channel({
                    setVolume(value) {
                        if (++calls === 2) throw Error('busy');
                        volumes[role === 'bgm' ? 0 : index + 1] = value;
                    },
                }),
        });
        const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
        engine.bgm(clip);
        engine.sfx(clip);
        engine.sfx(clip, { mergeWindowMs: 0 });
        const silence = () => (method === 'setMuted' ? engine.setMuted(true) : engine.setVolume('master', 0));
        assert.throws(silence, /busy/);
        assert.deepEqual(volumes, [0, 1, 0]);
        silence();
        assert.deepEqual(volumes, [0, 0, 0]);
        const afterRetry = calls;
        silence();
        assert.equal(calls, afterRetry);
        engine.dispose();
        owner.dispose();
        assets.dispose();
    });
}

function miniContext(overrides: Partial<MiniGameInnerAudioContext>): MiniGameInnerAudioContext {
    return {
        src: '',
        loop: false,
        volume: 1,
        play() {},
        pause() {},
        stop() {},
        destroy() {},
        onEnded() {},
        ...overrides,
    };
}

it('a late ended event while paused preserves looping music but a host error still closes it', async () => {
    const { assets, owner } = await warmClip();
    let plays = 0;
    let ended!: () => void;
    let failed!: (error: unknown) => void;
    const context = miniContext({
        play() {
            plays++;
        },
        onEnded(cb) {
            ended = cb;
        },
        onError(cb) {
            failed = cb;
        },
    });
    const backend = createMiniGameAudioBackend({ host: { createInnerAudioContext: () => context } });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    engine.bgm(clip);
    const resume = engine.acquireSuspensionHold('ad', owner);
    ended();
    assert.equal(plays, 1);
    resume();
    assert.deepEqual([plays, engine.inspect().bgmPlaying], [2, true]);
    engine.acquireSuspensionHold('ad', owner);
    failed(Error('playback failed'));
    assert.equal(engine.inspect().bgmKeyId, null);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    owner.dispose();
    engine.dispose();
    assets.dispose();
});

for (const kind of ['bgm', 'sfx'] as const) {
    it(`destroys a ${kind} context and frees its lease when unregistration throws`, async () => {
        const { assets, owner } = await warmClip();
        let ended!: () => void;
        let destroyed = 0;
        const context = miniContext({
            onEnded(cb) {
                ended = cb;
            },
            offEnded() {},
            onError() {},
            offError() {
                throw Error('unregister');
            },
            destroy() {
                destroyed++;
            },
        });
        const backend = createMiniGameAudioBackend({ host: { createInnerAudioContext: () => context } });
        const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
        const ticket = engine[kind](clip);
        if (kind === 'bgm') assert.throws(ticket.stop, { code: 'FORGE_SCOPE_DISPOSE_FAILED' });
        else assert.throws(ended, /unregister/);
        assert.deepEqual([destroyed, backend.getPooledContextCount(), assets.inspect().activeLeaseCount], [1, 0, 0]);
        engine.dispose();
        assert.equal(destroyed, 1);
        owner.dispose();
        assets.dispose();
    });
}

it('a conflicting batch cannot leave an unobserved first request', async () => {
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            return payload<K>();
        },
        release() {},
    });
    const owner = new Scope();
    await assert.rejects(assets.preload([clip, { ...clip, path: 'other' }], owner), {
        code: 'FORGE_ASSET_KEY_CONFLICT',
    });
    await owner.whenSettled();
    assert.equal(assets.inspect().activeLeaseCount, 0);
    assert.equal(owner.inspect().children.length, 0);
    owner.dispose();
    assets.dispose();
});

it('attempts to destroy every idle node even after a host exception', async () => {
    const host = createMemoryNodeHost();
    let attempts = 0;
    const pool = new NodePool(
        {
            ...host,
            destroyNode() {
                if (++attempts === 1) throw Error('destroy');
            },
        },
        () => host.createNode('cell'),
    );
    await pool.warmup(3);
    assert.throws(() => pool.clear(), { code: 'FORGE_NODE_POOL_CLEAR_FAILED' });
    assert.equal(attempts, 3);
    pool.dispose();
});

it('releases the audio hold on pause failure and drains all channels on stop failure', async () => {
    const { assets, owner } = await warmClip();
    let destroyed = 0;
    const backend = createNativeAudioBackend({
        warmupVoices: 2,
        createChannel: () =>
            channel({
                pause() {
                    throw Error('pause');
                },
                stop() {
                    throw Error('stop');
                },
                destroy() {
                    destroyed++;
                },
            }),
    });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    engine.bgm(clip);
    assert.throws(() => engine.acquireSuspensionHold('sample', owner), /pause/);
    assert.equal(engine.inspect().activeHoldCount, 0);
    assert.deepEqual([destroyed, engine.inspect().bgmKeyId, assets.inspect().activeLeaseCount], [1, null, 0]);
    assert.equal(engine.sfx(clip).status, 'playing');
    assert.throws(() => engine.dispose(), { code: 'FORGE_AUDIO_DISPOSE_FAILED' });
    assert.equal(destroyed, 3);
    assert.equal(backend.getPooledContextCount(), 0);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    owner.dispose();
    assets.dispose();
});

it('closes a voice if its owner dies while the host starts playback', async () => {
    const { assets, owner } = await warmClip();
    let stops = 0;
    const backend = createNativeAudioBackend({
        createChannel: () =>
            channel({
                play() {
                    owner.dispose();
                },
                stop() {
                    stops++;
                },
            }),
    });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    assert.equal(engine.sfx(clip, { owner }).status, 'dropped-disposed');
    assert.equal(stops, 1);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    engine.dispose();
    assets.dispose();
});

it('does not call play on a context that failed synchronously in its src setter', async () => {
    const { assets, owner } = await warmClip();
    let fail: (e: unknown) => void;
    let plays = 0;
    const backend = createMiniGameAudioBackend({
        host: {
            createInnerAudioContext() {
                return {
                    loop: false,
                    volume: 1,
                    set src(value: string) {
                        fail(value);
                    },
                    onError(cb) {
                        fail = cb;
                    },
                    onEnded() {},
                    play() {
                        plays++;
                    },
                    pause() {},
                    stop() {},
                    destroy() {},
                };
            },
        },
    });
    const engine = new AudioEngine({ assets, backend, clock: new SystemClockDriver(false) });
    engine.sfx(clip);
    engine.bgm(clip);
    assert.equal(plays, 0);
    assert.equal(assets.inspect().activeLeaseCount, 0);
    assert.equal(engine.inspect().bgmPlaying, false);
    engine.dispose();
    owner.dispose();
    assets.dispose();
});
