import assert from 'node:assert/strict';
import { it } from 'node:test';
import { effect, PersistStore, Scope, SystemClockDriver } from '@forge/core';
import { PrivacyGate } from '@forge/runtime';
import { createMiniGameSdkAdapter, GameSdk, standaloneGameConfig, type SdkAdapter } from '@forge/runtime/channels';
import { TelemetryQueue } from '@forge/runtime/commerce';

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function openAds(owner: Scope, adapter: SdkAdapter, privacy?: PrivacyGate) {
    const sdk = new GameSdk({
        owner,
        adapter,
        privacy,
        runtime: { platform: 'wechat', preview: false },
        clock: new SystemClockDriver(),
        config: {
            ...standaloneGameConfig,
            sdk: { ...standaloneGameConfig.sdk, ads: { banner: 'footer', reward: 'video', interstitial: 'popup' } },
        },
    });
    await sdk.initialize();
    return sdk;
}

it('blocks deferred banner creation and display on revocation, then releases the consent listener', async () => {
    const app = new Scope(),
        page = new Scope();
    const privacy = new PrivacyGate({ platform: 'wechat', requiresExplicitConsent: true, policyVersion: 1 });
    const calls: string[] = [];
    const sdk = await openAds(
        app,
        createMiniGameSdkAdapter('wechat', {
            getWindowInfo: () => ({ windowWidth: 400, windowHeight: 800 }),
            createBannerAd({ style }) {
                calls.push('create');
                return {
                    style,
                    onResize(fn) {
                        fn({ width: 300, height: 64 });
                    },
                    offResize() {},
                    onError() {},
                    offError() {},
                    async show() {
                        calls.push('show');
                    },
                    hide() {
                        calls.push('hide');
                    },
                    destroy() {
                        calls.push('destroy');
                    },
                };
            },
        }),
        privacy,
    );
    const before = app.inspect().cleanupCount;
    assert.throws(() => sdk.ads.mountBanner('banner', page), { code: 'FORGE_PRIVACY_BLOCKED' });
    privacy.grantConsent();
    const banner = sdk.ads.mountBanner('banner', page);
    privacy.declineConsent();
    banner.setBottomSpace(0.7);
    sdk.notifyVisibility(true);
    await nextTurn();
    assert.equal(calls.length, 0);

    privacy.grantConsent();
    privacy.declineConsent();
    await nextTurn();
    assert.ok(calls.includes('create'));
    assert.ok(!calls.includes('show'));
    privacy.grantConsent();
    await nextTurn();
    assert.equal(calls.at(-1), 'show');
    privacy.declineConsent();
    assert.equal(calls.at(-1), 'hide');
    await banner.dispose();
    assert.equal(calls.at(-1), 'destroy');
    assert.equal(page.inspect().cleanupCount, 0);
    assert.equal(app.inspect().cleanupCount, before);
    privacy.grantConsent();
    await nextTurn();
    assert.equal(calls.at(-1), 'destroy');
    const shows = () => calls.filter((event) => event === 'show').length;
    const visibleCount = shows();
    sdk.ads.mountBanner('banner', page).setBottomSpace(0.7);
    page.dispose();
    privacy.declineConsent();
    await nextTurn();
    assert.equal(shows(), visibleCount);
    privacy.grantConsent();
    sdk.ads.mountBanner('banner', app).setBottomSpace(0.7);
    privacy.dispose();
    await nextTurn();
    assert.equal(shows(), visibleCount);
    assert.equal(privacy.status(), 'disposed');
    await sdk.close();
    app.dispose();
});

it('keeps other banners gated after one owner closes and detaches all subscriptions on SDK close', async () => {
    const app = new Scope(),
        page = new Scope(),
        other = new Scope();
    const privacy = new PrivacyGate({ platform: 'android-apk', policyVersion: 1 });
    privacy.grantConsent();
    const spaces: (number | null)[] = [];
    const sdk = await openAds(
        app,
        {
            id: 'ads',
            banner: () => ({
                setBottomSpace(top) {
                    spaces.push(top);
                },
                dispose() {},
            }),
        },
        privacy,
    );
    sdk.ads.mountBanner('banner', page).setBottomSpace(0.5);
    sdk.ads.mountBanner('banner', other).setBottomSpace(0.8);
    page.dispose();
    spaces.length = 0;
    privacy.declineConsent();
    assert.deepEqual(spaces, [null]);
    sdk.notifyVisibility(false);
    privacy.grantConsent();
    assert.ok(spaces.every((v) => v === null));
    sdk.notifyVisibility(true);
    assert.equal(spaces.at(-1), 0.8);
    await sdk.close();
    assert.equal(app.inspect().cleanupCount, 0);
    assert.equal(other.inspect().cleanupCount, 0);
    const count = spaces.length;
    privacy.declineConsent();
    assert.equal(spaces.length, count);
    other.dispose();
    app.dispose();
    privacy.dispose();
});

it('persists revocation before notifying a throwing screen and rejects pending authorization waiters', async () => {
    const files = new Map<string, string>();
    const disk = {
        getItem: (key: string) => files.get(key) ?? null,
        setItem(key: string, value: string) {
            files.set(key, value);
        },
        removeItem(key: string) {
            files.delete(key);
        },
    };
    const owner = new Scope();
    const persist = new PersistStore('privacy:', disk);
    const gate = new PrivacyGate({ platform: 'android-apk', policyVersion: 1, persist });
    gate.grantConsent();
    const observe = (privacy: PrivacyGate) =>
        effect(() => {
            if (privacy.status() === 'declined') throw Error('screen closed');
        }, owner);
    observe(gate);
    assert.throws(() => gate.declineConsent(), /screen closed/);
    assert.equal(gate.consented, false);
    persist.dispose();
    const reload = new PersistStore('privacy:', disk);
    const next = new PrivacyGate({ platform: 'android-apk', policyVersion: 1, persist: reload });
    assert.equal(next.consented, false);
    observe(next);
    const waiting = next.whenConsented(owner);
    assert.throws(() => next.declineConsent(), /screen closed/);
    await assert.rejects(waiting, { code: 'FORGE_PRIVACY_DECLINED' });
    gate.dispose();
    next.dispose();
    owner.dispose();
    reload.dispose();
});

it('blocks access in memory even if the storage backend fails during revocation', () => {
    const persist = new PersistStore('privacy:', {
        getItem: () => null,
        setItem() {},
        removeItem() {
            throw Error('disk unavailable');
        },
    });
    const gate = new PrivacyGate({ platform: 'android-apk', policyVersion: 1, persist });
    gate.grantConsent();
    assert.throws(() => gate.declineConsent(), /disk unavailable/);
    assert.equal(gate.consented, false);
    gate.dispose();
    persist.dispose();
});

it('treats contradictory completed counts as unconfirmed and reads each host callback synchronously', async () => {
    for (const count of [0, -1, NaN, 1.2, Number.MAX_SAFE_INTEGER + 1, undefined, 3]) {
        const owner = new Scope();
        let close!: (value?: { isEnded?: boolean; count?: number }) => void;
        const sdk = await openAds(
            owner,
            createMiniGameSdkAdapter('wechat', {
                createRewardedVideoAd: () => ({
                    onClose(fn) {
                        close = fn;
                    },
                    offClose() {},
                    onError() {},
                    offError() {},
                    async load() {},
                    async show() {
                        const response = { isEnded: true, count };
                        close(response);
                        response.count = 4;
                    },
                }),
            }),
        );
        const result = await sdk.ads.showRewarded('reward', owner);
        if (count === undefined || count === 3) {
            assert.equal(result.status, 'completed');
            assert.equal(result.completedCount, count ?? 1);
        } else {
            assert.equal(result.status, 'failed');
            assert.equal(result.completedCount ?? 0, 0);
        }
        await sdk.close();
        owner.dispose();
    }
});

it('schedules one follow-up frame for events arriving during a failed telemetry send without retry loops', async () => {
    for (const recovered of [true, false]) {
        const frames: (() => void)[] = [];
        const sent: string[][] = [];
        let complete!: (ok: boolean) => void;
        const queue = new TelemetryQueue({
            scheduleEndOfFrame(callback) {
                frames.push(callback);
            },
            async transport(batch) {
                sent.push(batch.map((record) => record.event));
                if (sent.length > 1) return recovered;
                return new Promise<boolean>((resolve) => {
                    complete = resolve;
                });
            },
        });
        queue.track('A');
        frames.shift()!();
        queue.track('B');
        queue.track('C');
        complete(false);
        await nextTurn();
        assert.equal(frames.length, 1);
        frames.shift()!();
        await nextTurn();
        assert.deepEqual(sent, [['A'], ['A', 'B', 'C']]);
        assert.equal(frames.length, 0);
        assert.equal(queue.inspect().bufferedCount, recovered ? 0 : 3);
        queue.dispose();
    }
});

it('ignores a replayed close while registering or loading and accepts a synchronous close during show', async () => {
    for (const replay of ['register', 'load']) {
        const app = new Scope();
        let shows = 0;
        let close!: (value: { isEnded: boolean }) => void;
        const sdk = await openAds(
            app,
            createMiniGameSdkAdapter('wechat', {
                createRewardedVideoAd: () => ({
                    onClose(fn) {
                        close = fn;
                        if (replay === 'register') close({ isEnded: true });
                    },
                    offClose() {},
                    onError() {},
                    offError() {},
                    async load() {
                        if (replay === 'load') close({ isEnded: true });
                    },
                    async show() {
                        shows++;
                        close({ isEnded: false });
                    },
                }),
            }),
        );
        const result = await sdk.ads.showRewarded('reward', app);
        assert.equal(result.status, 'skipped');
        assert.equal(shows, 1);
        await sdk.close();
        app.dispose();
    }
});

it('stops a revoked full-screen ad before creating the host or while awaiting its load', async () => {
    for (const kind of ['rewarded', 'interstitial']) {
        for (const phase of ['scheduled', 'loading']) {
            const app = new Scope(),
                page = new Scope();
            const privacy = new PrivacyGate({ platform: 'ios-app', policyVersion: 1 });
            privacy.grantConsent();
            const calls: string[] = [];
            let loaded!: () => void;
            const loading = new Promise<void>((resolve) => {
                loaded = resolve;
            });
            const video = () => {
                calls.push('create');
                let close!: (value: { isEnded: boolean }) => void;
                return {
                    onClose(fn: typeof close) {
                        close = fn;
                    },
                    offClose() {},
                    onError() {},
                    offError() {},
                    load() {
                        calls.push('load');
                        return loading;
                    },
                    async show() {
                        calls.push('show');
                        close({ isEnded: true });
                    },
                    destroy() {
                        calls.push('destroy');
                    },
                };
            };
            const sdk = await openAds(
                app,
                createMiniGameSdkAdapter('wechat', {
                    createRewardedVideoAd: video,
                    createInterstitialAd: video,
                }),
                privacy,
            );
            const before = app.inspect().cleanupCount;
            const task =
                kind === 'rewarded'
                    ? sdk.ads.showRewarded('reward', page).then((result) => result.status)
                    : sdk.ads.showInterstitial('interstitial', page).then(
                          () => 'shown',
                          (error) => error.code,
                      );
            if (phase === 'loading') await nextTurn();
            privacy.declineConsent();
            await nextTurn();
            assert.deepEqual(calls, phase === 'loading' ? ['create', 'load', 'destroy'] : []);
            loaded();
            assert.equal(await task, kind === 'rewarded' ? 'failed' : 'FORGE_PRIVACY_BLOCKED');
            await nextTurn();
            assert.equal(sdk.fullscreenBusy, false);
            assert.equal(app.inspect().cleanupCount, before);
            assert.equal(page.inspect().cleanupCount, 0);
            assert.ok(!calls.some((event) => event === 'show'));
            await sdk.close();
            privacy.dispose();
            page.dispose();
            app.dispose();
        }
    }
});

it('settles authorization waiters and starts integrations even if a grant observer throws', async () => {
    const privacy = new PrivacyGate({ platform: 'android-apk', policyVersion: 1 });
    const page = new Scope();
    let started = 0;
    privacy.registerThirdPartySdk('test', () => {
        started++;
    });
    const granted = privacy.whenConsented(page);
    effect(() => {
        if (privacy.status() === 'granted') throw Error('screen gone');
    }, page);
    assert.throws(() => privacy.grantConsent(), /screen gone/);
    assert.equal(page.inspect().cleanupCount, 1);
    await granted;
    assert.equal(privacy.consented, true);
    assert.equal(started, 1);
    page.dispose();
    privacy.dispose();
});

it('attempts each banner cleanup and reports errors when closing the SDK', async () => {
    for (const broken of ['window', 'resize', 'destroy']) {
        const app = new Scope();
        const calls: string[] = [];
        const release = (name: string) => {
            calls.push(name);
            if (name === broken) throw Error('failed ' + name);
        };
        const sdk = await openAds(
            app,
            createMiniGameSdkAdapter('wechat', {
                getWindowInfo: () => ({ windowWidth: 400, windowHeight: 800 }),
                onWindowResize() {},
                offWindowResize() {
                    release('window');
                },
                onDeviceOrientationChange() {},
                offDeviceOrientationChange() {
                    release('orientation');
                },
                createBannerAd({ style }) {
                    return {
                        style,
                        onResize() {},
                        offResize() {
                            release('resize');
                        },
                        onError() {},
                        offError() {
                            release('error');
                        },
                        async show() {},
                        hide() {},
                        async destroy() {
                            release('destroy');
                        },
                    };
                },
            }),
        );
        sdk.ads.mountBanner('banner', app).setBottomSpace(0.7);
        await assert.rejects(sdk.close(), { code: 'SDK_CLEANUP_FAILED' });
        assert.deepEqual(calls.sort(), ['destroy', 'error', 'orientation', 'resize', 'window']);
        app.dispose();
    }
});

it('shows the banner again when consent or visibility returns before the old display confirmation', async () => {
    const app = new Scope();
    const privacy = new PrivacyGate({ platform: 'ios-app', policyVersion: 1 });
    privacy.grantConsent();
    let confirm!: () => void,
        visible = false,
        shows = 0;
    const adapter = createMiniGameSdkAdapter('wechat', {
        getWindowInfo: () => ({ windowWidth: 400, windowHeight: 800 }),
        createBannerAd: ({ style }) => ({
            style,
            onResize(fn) {
                fn({ width: 300, height: 60 });
            },
            offResize() {},
            onError() {},
            offError() {},
            show() {
                visible = true;
                shows++;
                return new Promise<void>((resolve) => {
                    confirm = resolve;
                });
            },
            hide() {
                visible = false;
            },
            destroy() {},
        }),
    });
    const sdk = await openAds(app, adapter, privacy);
    sdk.ads.mountBanner('banner', app).setBottomSpace(0.7);
    await nextTurn();
    privacy.declineConsent();
    privacy.grantConsent();
    assert.equal(visible, false);
    confirm();
    await nextTurn();
    assert.equal(visible, true);
    sdk.notifyVisibility(false);
    sdk.notifyVisibility(true);
    assert.equal(visible, false);
    confirm();
    await nextTurn();
    assert.equal(visible, true);
    assert.equal(shows, 3);
    confirm();
    await sdk.close();
    privacy.dispose();
    app.dispose();
});
