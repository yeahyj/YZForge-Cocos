import assert from 'node:assert/strict';
import { it } from 'node:test';
import { effect, Scope, SystemClockDriver, PersistStore } from '@forge/core';
import { HttpClient, NativeOrderedEventBridge, PrivacyGate, RuntimeTelemetry } from '@forge/runtime';
import { QualityManager, TelemetryQueue } from '@forge/runtime/commerce';
import { createMiniGameSdkAdapter, GameSdk, standaloneGameConfig, type SdkAdapter } from '@forge/runtime/channels';
import { HotUpdateValidator } from '@forge/runtime/native';

function sdkWith(owner: Scope, adapter: SdkAdapter) {
    return new GameSdk({
        owner,
        adapter,
        clock: new SystemClockDriver(),
        runtime: { preview: false, platform: 'web' },
        config: {
            ...standaloneGameConfig,
            sdk: { ...standaloneGameConfig.sdk, ads: { banner: 'banner1', video: 'video1', interstitial: 'ad1' } },
        },
    });
}

it('closes an SDK only once, awaiting banners and detaching feed listeners while both scopes remain alive', async () => {
    const app = new Scope('app'),
        screen = new Scope('screen');
    let release!: () => void, emit!: (status: 'feedEnter' | 'feedExit') => void;
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    const calls: string[] = [];
    const sdk: GameSdk = sdkWith(app, {
        id: 'mock',
        onFeedStatus(fn) {
            emit = fn;
            return () => calls.push('off');
        },
        banner: () => ({
            setBottomSpace() {},
            dispose() {
                calls.push('banner');
                return pending;
            },
        }),
        stop() {
            calls.push('stop');
            sdk.dispose();
        },
        dispose() {
            calls.push('dispose');
        },
    });
    await sdk.initialize();
    sdk.douyin.feed.onStatus((v) => calls.push(v), screen);
    emit('feedEnter');
    assert.throws(() => sdk.ads.mountBanner('constructor', screen), { code: 'SDK_NOT_CONFIGURED' });
    const banner = sdk.ads.mountBanner('banner', screen);
    const closing = sdk.close();
    assert.equal(sdk.close(), closing);
    await new Promise<void>((r) => setImmediate(r));
    emit('feedExit');
    assert.deepEqual(calls, ['feedEnter', 'off', 'stop', 'banner']);
    assert.equal(screen.inspect().cleanupCount, 0);
    release();
    await closing;
    await banner.dispose();
    assert.deepEqual(calls, ['feedEnter', 'off', 'stop', 'banner', 'dispose']);
    await assert.rejects(sdk.initialize(), { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(app.inspect().cleanupCount, 0);
    app.dispose();
    screen.dispose();
});

it('preserves immediate user gestures and lets all abort callbacks run even if an adapter throws', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const app = new Scope(),
        screen = new Scope();
    let entered = false;
    const sdk = sdkWith(app, {
        id: 'host',
        addShortcut(signal) {
            entered = true;
            return new Promise<void>((_, reject) => {
                signal.onAbort(() => {
                    throw Error('host error');
                });
                signal.onAbort(reject);
            });
        },
    });
    await sdk.initialize();
    const shortcut = sdk.douyin.shortcut.add(screen);
    assert.equal(entered, true);
    screen.dispose();
    await assert.rejects(shortcut, { code: 'FORGE_SCOPE_DISPOSED' });
    await sdk.close();
    await app.whenSettled();
    assert.equal(logged.mock.callCount(), 1);
    app.dispose();
});

it('does not start a deferred SDK action after close or reopen a never-initialized SDK', async () => {
    const owner = new Scope();
    const idle = sdkWith(owner, { id: 'idle' });
    await idle.close();
    await assert.rejects(idle.initialize(), { code: 'FORGE_SCOPE_DISPOSED' });
    let calls = 0;
    const sdk = sdkWith(owner, {
        id: 'host',
        async vibrate() {
            calls++;
        },
    });
    await sdk.initialize();
    const task = sdk.device.vibrate(owner);
    const closed = sdk.close();
    await assert.rejects(task, { code: 'FORGE_SCOPE_DISPOSED' });
    await closed;
    assert.equal(calls, 0);
    owner.dispose();
});

it('cleans partially assembled adapters in reverse order when a custom integration throws', async () => {
    const owner = new Scope();
    const calls: string[] = [];
    assert.throws(
        () =>
            new GameSdk({
                owner,
                config: { ...standaloneGameConfig, sdk: { ...standaloneGameConfig.sdk, integration: 'broken' } },
                runtime: { platform: 'web', preview: false },
                clock: new SystemClockDriver(),
                adapter: {
                    id: 'base',
                    dispose() {
                        calls.push('base');
                    },
                },
                integrations: {
                    broken({ use }) {
                        use({
                            id: 'child',
                            dispose() {
                                calls.push('child');
                            },
                        });
                        throw Error('missing configuration');
                    },
                },
            }),
        /missing configuration/,
    );
    await owner.whenSettled();
    assert.deepEqual(calls, ['child', 'base']);
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
});

it('releases both kinds of platform video once and accepts only explicit reward completion', async () => {
    const owner = new Scope();
    let destroyed = 0,
        detached = 0;
    const video = () => {
        let close!: (result?: { isEnded?: boolean }) => void;
        return {
            async load() {},
            async show() {
                close();
                close({ isEnded: true });
            },
            onClose(fn: typeof close) {
                close = fn;
            },
            offClose() {
                detached++;
            },
            onError() {},
            offError() {
                detached++;
            },
            async destroy() {
                destroyed++;
            },
        };
    };
    const sdk = sdkWith(
        owner,
        createMiniGameSdkAdapter('wechat', { createRewardedVideoAd: video, createInterstitialAd: video }),
    );
    await sdk.initialize();
    assert.equal((await sdk.ads.showRewarded('video', owner)).status, 'failed');
    assert.equal((await sdk.ads.showInterstitial('interstitial', owner)).shown, true);
    await sdk.close();
    assert.deepEqual([destroyed, detached], [2, 4]);
    owner.dispose();
});

it('stops a late recording without returning the closed page to recording state', async () => {
    const app = new Scope(),
        page = new Scope();
    let started!: () => void,
        stopped!: () => void,
        stopCount = 0;
    const sdk = sdkWith(
        app,
        createMiniGameSdkAdapter('douyin', {
            shareAppMessage() {},
            getGameRecorderManager: () => ({
                start() {},
                stop() {
                    stopCount++;
                },
                onStart(cb) {
                    started = cb;
                },
                onStop(cb) {
                    stopped = cb;
                },
                onError() {},
            }),
        }),
    );
    await sdk.initialize();
    const starting = sdk.douyin.recorder.start(page);
    page.dispose();
    await assert.rejects(starting, { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(stopCount, 1);
    started();
    assert.equal(stopCount, 2);
    assert.equal(sdk.douyin.recorder.snapshot().state, 'stopping');
    stopped();
    assert.equal(sdk.douyin.recorder.snapshot().state, 'idle');
    await sdk.close();
    assert.equal(stopCount, 2);
    app.dispose();
});

it('releases request counters, timer and listeners when the scheduler fires inline or fails', async () => {
    for (const mode of ['inline', 'failed', 'cancel']) {
        const owner = new Scope('http');
        let cleared = 0,
            sent = 0;
        const client = new HttpClient({
            baseUrl: 'https://example.invalid',
            schedule(timeout) {
                if (mode === 'inline') timeout();
                if (mode === 'failed') throw Error('unavailable');
                return () => {
                    cleared++;
                };
            },
            transport: {
                send() {
                    sent++;
                    owner.dispose();
                    throw Error('transport');
                },
            },
        });
        const code = mode === 'inline' ? 'HTTP_TIMEOUT' : mode === 'failed' ? 'HTTP_NETWORK' : 'FORGE_SCOPE_DISPOSED';
        await assert.rejects(client.request({ url: '/data' }, owner), { code });
        await owner.whenSettled();
        assert.equal(sent, mode === 'cancel' ? 1 : 0);
        assert.equal(cleared, mode === 'failed' ? 0 : 1);
        assert.equal(client.inspect().pending, 0);
        assert.equal(owner.inspect().cleanupCount, 0);
        owner.dispose();
    }
});

it('buffers a native burst, resumes in order and defers reentrant events to a new frame', () => {
    const clock = new SystemClockDriver();
    const live = new Scope(),
        closed = new Scope();
    let frame!: () => void;
    let scheduled = 0;
    const bridge = new NativeOrderedEventBridge({
        clock,
        maxDedupHistory: 2,
        scheduleNextSafeFrame(cb) {
            scheduled++;
            frame = cb;
            return () => {};
        },
    });
    const delivered: number[] = [];
    bridge.on(
        'event',
        (event) => {
            if (event.bridgeSeq === 1) {
                closed.dispose();
                clock.setBackground(true);
                assert.equal(bridge.pendingCount, 2);
                bridge.postFromNative({ type: 'event', payload: 4 });
            } else if (event.bridgeSeq === 4) bridge.postFromNative({ type: 'event', payload: 5 });
        },
        live,
    );
    const same = (e: { bridgeSeq: number }) => {
        delivered.push(e.bridgeSeq);
    };
    bridge.on('event', same, closed);
    bridge.on('event', same, live);
    const post = (eventId: string) => bridge.postFromNative({ type: 'event', payload: eventId, eventId });
    clock.setBackground(true);
    assert.deepEqual([post('a'), post('a'), post('b'), post('c')], [true, false, true, true]);
    assert.equal(scheduled, 0);
    clock.setBackground(false);
    frame();
    assert.deepEqual(delivered, [1]);
    clock.setBackground(false);
    frame();
    assert.deepEqual(delivered, [1, 2, 3, 4]);
    frame();
    assert.deepEqual(delivered, [1, 2, 3, 4, 5]);
    assert.ok(post('a'));
    bridge.dispose();
    assert.equal(live.inspect().cleanupCount, 0);
    live.dispose();
});

it('updates the quality rolling average and publishes coherent tiers and profiles after a window reset', () => {
    const manager = new QualityManager({ clock: new SystemClockDriver(), windowSizeFrames: 10, cooldownMs: 0 });
    const owner = new Scope();
    const samples: string[] = [];
    effect(() => {
        samples.push(manager.tier() + '/' + manager.profile().tier);
    }, owner);
    for (let i = 0; i < 10; i++) manager.recordFrame(20);
    assert.equal(manager.tier.peek(), 'high');
    manager.recordFrame(61);
    assert.equal(manager.tier.peek(), 'medium');
    assert.equal(manager.computeFramePercentiles().p95Ms, 0);
    for (let i = 0; i < 10; i++) manager.recordFrame(14);
    assert.deepEqual(samples, ['high/high', 'medium/medium', 'high/high']);
    manager.setManualTier('high');
    manager.reportThermalState('critical');
    manager.setManualTier(null);
    assert.equal(manager.tier.peek(), 'low');
    owner.dispose();
    manager.dispose();
});

it('removes a previous consent at revocation and cancels pending initialization', async () => {
    const files = new Map<string, string>();
    const disk = {
        getItem: (k: string) => files.get(k) ?? null,
        setItem: (k: string, v: string) => {
            files.set(k, v);
        },
        removeItem: (k: string) => {
            files.delete(k);
        },
    };
    const persist = new PersistStore('privacy:', disk);
    const gate = new PrivacyGate({ platform: 'android-apk', policyVersion: 1, persist });
    let count = 0;
    gate.registerThirdPartySdk('analytics', () => {
        count++;
    });
    gate.grantConsent();
    gate.declineConsent();
    await Promise.resolve();
    assert.equal(count, 0);
    persist.dispose();
    const reload = new PersistStore('privacy:', disk);
    const next = new PrivacyGate({ platform: 'android-apk', policyVersion: 1, persist: reload });
    assert.equal(next.consented, false);
    next.grantConsent();
    next.registerThirdPartySdk('analytics', () => {
        count++;
    }).dispose();
    await Promise.resolve();
    assert.equal(count, 0);
    next.dispose();
    await assert.rejects(next.whenConsented(), { code: 'FORGE_PRIVACY_DISPOSED' });
    gate.dispose();
    reload.dispose();
});

it('rejects mini-game authorization waiters when the caller or gate is disposed', async () => {
    const owner = new Scope();
    let approve!: () => void;
    const gate = new PrivacyGate({
        platform: 'wechat',
        policyVersion: 1,
        miniGameHost: {
            requirePrivacyAuthorize({ success }) {
                approve = success;
            },
        },
    });
    const first = gate.whenConsented(owner);
    owner.dispose();
    approve();
    await assert.rejects(first, { code: 'FORGE_SCOPE_DISPOSED' });
    const second = gate.whenConsented();
    gate.dispose();
    approve();
    await assert.rejects(second, { code: 'FORGE_PRIVACY_DISPOSED' });
});

it('filters damaged spool records and stops sending batches when consent is revoked', async () => {
    const privacy = new PrivacyGate({ platform: 'ios-app', policyVersion: 1 });
    privacy.grantConsent();
    const sent: string[] = [];
    let raw = JSON.stringify([
        null,
        { seq: 7, event: 'saved', timestampMs: 1, props: {} },
        { seq: 8, event: 'bad', timestampMs: 2, props: [1] },
    ]);
    const queue = new TelemetryQueue({
        privacy,
        maxBatchSize: 1,
        storage: {
            getItem: () => raw,
            setItem: (_key, v) => {
                raw = v;
            },
            removeItem: () => {
                raw = '';
            },
        },
        scheduleEndOfFrame: () => {},
        async transport(batch) {
            sent.push(batch[0].event);
            privacy.declineConsent();
            return true;
        },
    });
    queue.track('later');
    assert.equal(await queue.flushNow(), 1);
    assert.deepEqual(sent, ['saved']);
    assert.equal(queue.inspect().droppedEvents, 2);
    assert.equal(JSON.parse(raw)[0].seq, 8);
    queue.dispose();
    privacy.dispose();
});

it('inspects wrapped timing records by domain in arrival order', () => {
    const timings = new RuntimeTelemetry(3);
    timings.begin('ui.open', 'evicted')!.end('ok');
    timings.begin('ui.open', 'first')!.end('ok');
    timings.begin('asset.acquire', 'other')!.end('ok');
    timings.begin('ui.release', 'last')!.end('ok');
    assert.deepEqual(
        timings.inspect('ui').map((t) => t.key),
        ['first', 'last'],
    );
});

it('validates optional dependencies and snapshots activation input before async staging', async () => {
    const files = new Map<string, Uint8Array>();
    const downloaded: string[] = [];
    const validator = new HotUpdateValidator({
        clientVersion: '1.0',
        assetFormatVersion: 1,
        verifySignature: () => true,
        digest: (data) => String(data[0]),
        fs: {
            readFile: (k) => files.get(k) ?? null,
            writeFile(k, v) {
                files.set(k, v);
            },
            removePath(k) {
                files.delete(k);
            },
        },
        async downloadFile(_id, b) {
            downloaded.push(b);
            return Uint8Array.of(1);
        },
    });
    const bundle = (name: string, dependencies: string[] = []) => ({
        bundle: name,
        version: '1',
        required: name === 'start',
        dependencies,
        files: [{ path: 'index', sizeBytes: 1, checksum: '1' }],
    });
    const manifest = {
        releaseId: 'one',
        minClientVersion: '1',
        assetFormatVersion: 1,
        signature: 'signed',
        bundles: [bundle('start', ['core']), bundle('core'), bundle('optional')],
    };
    const invalid = { ...manifest, bundles: [...manifest.bundles, bundle('a', ['b']), bundle('b', ['a'])] };
    assert.equal(validator.validateManifest(invalid).ok, false);
    assert.equal((await validator.stageAndActivate(invalid)).status, 'failed');
    const request = validator.stageAndActivate(manifest);
    manifest.releaseId = 'changed';
    manifest.bundles[0].files[0].path = 'changed';
    assert.equal((await request).activeReleaseId, 'one');
    assert.deepEqual(downloaded, ['core', 'start']);
    assert.ok(files.has('hotupdate/releases/one/start/index'));
});
