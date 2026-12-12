import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { Scope, SystemClockDriver } from '@forge/core';
import { AssetCache, AudioEngine, createMiniGameAudioBackend, type MiniGameInnerAudioContext } from '@forge/runtime';

const clip = defineAssetKey('sample', 'test', 'sample', 'AudioClip');

class Context implements MiniGameInnerAudioContext {
    src = '';
    loop = false;
    volume = 1;
    playing = false;
    destroyed = 0;
    ended = () => {};
    stopped = () => {};
    onEnded(fn: () => void) {
        this.ended = fn;
    }
    offEnded() {
        this.ended = () => {};
    }
    onStop(fn: () => void) {
        this.stopped = fn;
    }
    offStop() {
        this.stopped = () => {};
    }
    play() {
        this.playing = true;
    }
    pause() {
        this.playing = false;
    }
    stop() {
        this.playing = false;
    }
    destroy() {
        this.playing = false;
        this.destroyed++;
    }
    seek() {}
}

async function setup(configure?: (ctx: Context) => void) {
    const assets = new AssetCache({
        async load<K extends AssetKind>() {
            return { asset: {} as AssetTypeMap[K] };
        },
        release() {},
    });
    const owner = new Scope();
    (await assets.acquire(clip, owner)).release();
    const voices: Context[] = [];
    const backend = createMiniGameAudioBackend({
        host: {
            createInnerAudioContext() {
                const ctx = new Context();
                configure?.(ctx);
                voices.push(ctx);
                return ctx;
            },
        },
    });
    const clock = new SystemClockDriver(false);
    const engine = new AudioEngine({ assets, backend, clock });
    return {
        assets,
        voices,
        engine,
        close() {
            engine.dispose();
            owner.dispose();
            assets.dispose();
        },
    };
}

for (const control of ['pause', 'play'] as const) {
    it(`releases only the failed voices when ${control} throws and continues the suspension transition`, async () => {
        const { assets, engine, voices, close } = await setup();
        engine.bgm(clip);
        engine.sfx(clip);
        engine.sfx(clip, { mergeWindowMs: 0 });
        const release = control === 'play' ? engine.acquireSuspensionHold('ad') : undefined;
        voices[0][control] = () => {
            throw Error('music failed');
        };
        voices[1][control] = () => {
            throw Error('effect failed');
        };
        assert.throws(() => (release ? release() : engine.acquireSuspensionHold('ad')), /music failed/);
        release?.();
        assert.deepEqual(
            voices.map((ctx) => ctx.playing),
            [false, false, true],
        );
        assert.deepEqual(
            voices.map((ctx) => ctx.destroyed),
            [1, 1, 0],
        );
        const { bgmKeyId, activeSfxCount, activeHoldCount } = engine.inspect();
        assert.deepEqual(
            [bgmKeyId, activeSfxCount, activeHoldCount, assets.inspect().activeLeaseCount],
            [null, 1, 0, 1],
        );
        engine.bgm(clip);
        assert.equal(voices[3].playing, true);
        close();
        assert.equal(assets.inspect().activeLeaseCount, 0);
    });
}

for (const failure of ['seek', 'ended', 'stopped'] as const) {
    it(`retires the loop and its clip after replay fails during ${failure}`, async () => {
        const { assets, engine, voices, close } = await setup();
        engine.bgm(clip);
        const ctx = voices[0];
        const replay = failure === 'stopped' ? ctx.stopped : ctx.ended;
        ctx[failure === 'seek' ? 'seek' : 'play'] = () => {
            throw Error('host replay');
        };
        assert.throws(replay, /host replay/);
        assert.deepEqual(
            [engine.inspect().bgmPlaying, assets.inspect().activeLeaseCount, ctx.destroyed],
            [false, 0, 1],
        );
        engine.bgm(clip);
        replay();
        assert.equal(voices[1].playing, true);
        close();
        assert.equal(ctx.destroyed, 1);
    });
}

it('drops an uninitialised context and configures the next one on retry', async () => {
    let attempts = 0;
    const { assets, engine, voices, close } = await setup((ctx) => {
        Object.defineProperty(ctx, 'obeyMuteSwitch', {
            set() {
                if (++attempts === 1) throw Error('mute switch');
            },
        });
    });
    assert.throws(() => engine.bgm(clip), /mute switch/);
    assert.deepEqual(
        [voices[0].destroyed, engine.inspect().pooledContextCount, assets.inspect().activeLeaseCount],
        [1, 0, 0],
    );
    engine.bgm(clip);
    assert.deepEqual([attempts, voices.length, voices[1].playing], [2, 2, true]);
    close();
});
