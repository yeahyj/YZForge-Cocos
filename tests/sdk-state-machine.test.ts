import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Scope, SystemClockDriver, TransactionalPersistStore } from '@forge/core';
import { PrivacyGate } from '@forge/runtime';
import { RewardedAdController } from '@forge/runtime/commerce';
import {
    type ChannelCashier,
    type ChannelPurchaseDriver,
    createMiniGameSdkAdapter,
    createSdkScenario,
    GameSdk,
    type GamePaymentOptions,
    type SdkAdapter,
    standaloneGameConfig,
} from '@forge/runtime/channels';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function createSession(adapter: SdkAdapter) {
    const owner = new Scope();
    const privacy = new PrivacyGate({ platform: 'ios-app', policyVersion: 1 });
    privacy.grantConsent();
    const sdk = new GameSdk({
        adapter,
        owner,
        privacy,
        runtime: { platform: 'web', preview: true },
        clock: new SystemClockDriver(),
        config: {
            ...standaloneGameConfig,
            sdk: { ...standaloneGameConfig.sdk, ads: { interstitial: 'video', reward: 'reward', banner: 'banner' } },
        },
    });
    return {
        owner,
        privacy,
        sdk,
        async dispose() {
            await sdk.close();
            assert.equal(owner.inspect().cleanupCount, 0);
            owner.dispose();
            privacy.dispose();
        },
    };
}

function recordingSession(stopImmediately: boolean) {
    let started!: () => void, stopped!: (value: { videoPath: string; duration: number }) => void;
    const calls: string[] = [];
    const session = createSession(
        createMiniGameSdkAdapter('douyin', {
            shareAppMessage() {
                calls.push('share');
            },
            getGameRecorderManager: () => ({
                start() {
                    calls.push('start');
                    started();
                },
                stop() {
                    calls.push('stop');
                    if (stopImmediately) stopped({ duration: 6, videoPath: 'private.mp4' });
                },
                onStart(callback) {
                    started = callback;
                },
                onStop(callback) {
                    stopped = callback;
                },
                onError() {},
            }),
        }),
    );
    return { ...session, calls, complete: (videoPath: string) => stopped({ duration: 6, videoPath }) };
}

it('preserves synchronous recorder gestures, stops on revocation and protects the result path', async () => {
    const { sdk, owner, privacy, dispose, calls } = recordingSession(true);
    await sdk.initialize();
    const recorder = sdk.douyin.recorder;
    const start = recorder.start(owner);
    assert.deepEqual(calls, ['start']);
    await start;
    assert.equal(recorder.snapshot().state, 'recording');
    privacy.declineConsent();
    assert.deepEqual(calls, ['start', 'stop']);
    assert.deepEqual(recorder.snapshot(), { state: 'idle', startedAtMs: 0, durationMs: 0 });
    await assert.rejects(recorder.start(owner), { code: 'FORGE_PRIVACY_BLOCKED' });
    await assert.rejects(recorder.stop(owner), { code: 'FORGE_PRIVACY_BLOCKED' });
    await assert.rejects(recorder.shareVideo('private.mp4', owner), { code: 'FORGE_PRIVACY_BLOCKED' });
    privacy.grantConsent();
    assert.equal(recorder.snapshot().videoPath, undefined);
    await dispose();
    assert.deepEqual(calls, ['start', 'stop']);
});

it('discards a pending stop on revocation and keeps the old result hidden across renewed consent', async () => {
    const { sdk, owner, privacy, dispose, calls, complete } = recordingSession(false);
    await sdk.initialize();
    const recorder = sdk.douyin.recorder;
    for (const renewEarly of [false, true]) {
        await recorder.start(owner);
        const stopping = recorder.stop(owner);
        privacy.declineConsent();
        assert.equal(sdk.inspect().requests.pending, 0);
        if (renewEarly) privacy.grantConsent();
        complete('private.mp4');
        await assert.rejects(stopping, { code: 'FORGE_PRIVACY_BLOCKED' });
        if (!renewEarly) privacy.grantConsent();
        assert.deepEqual(recorder.snapshot(), { state: 'idle', startedAtMs: 0, durationMs: 0 });
    }
    await recorder.start(owner);
    const current = recorder.stop(owner);
    complete('new.mp4');
    assert.deepEqual(await current, { status: 'ready', videoPath: 'new.mp4', durationMs: 6000 });
    assert.equal(recorder.snapshot().videoPath, 'new.mp4');
    assert.deepEqual(calls, ['start', 'stop', 'start', 'stop', 'start', 'stop']);
    await dispose();
});

it('handles owner teardown reentering the driver before its cancellation handle is available', async () => {
    for (const shown of [false, true]) {
        const page = new Scope();
        let aborts = 0,
            waits = 0;
        let dismiss!: () => void;
        const dismissed = new Promise<void>((resolve) => {
            dismiss = resolve;
        });
        const controller = new RewardedAdController({
            clock: new SystemClockDriver(),
            driver: {
                isAvailable: () => true,
                loadAndShow(_id, callbacks) {
                    if (shown) callbacks.onShown();
                    page.dispose();
                    return () => {
                        aborts++;
                        return Promise.reject(Error('cannot cancel'));
                    };
                },
                waitForDismissal: () => {
                    waits++;
                    return dismissed;
                },
            },
        });
        const result = await controller.show('video', page);
        assert.equal(result.reason, 'owner-disposed');
        await turn();
        assert.equal(aborts, shown ? 0 : 1);
        assert.equal(waits, 1);
        assert.equal(controller.state.peek(), 'settling');
        dismiss();
        await dismissed;
        assert.equal(controller.state.peek(), 'idle');
        controller.dispose();
    }
});

it('shares a single initialization and cannot be resurrected by late success during shutdown', async () => {
    for (const end of ['success', 'failed', 'closed']) {
        const scenario = createSdkScenario({ manualInitialize: true });
        const { sdk, owner, dispose } = createSession(scenario.adapter);
        assert.equal(sdk.inspect().phase, 'idle');
        assert.equal(sdk.inspect().simulated, true);
        assert.equal(sdk.simulation, undefined);
        const starting = sdk.initialize();
        assert.equal(sdk.initialize(), starting);
        assert.equal(sdk.inspect().phase, 'starting');
        await assert.rejects(sdk.auth.login(owner), { code: 'SDK_NOT_READY' });
        const init = scenario.pending('initialize');
        if (end === 'success') {
            init.resolve();
            await starting;
            assert.equal(sdk.inspect().phase, 'ready');
        } else if (end === 'failed') {
            init.reject(Error('offline'));
            await assert.rejects(starting, /offline/);
            assert.equal(sdk.inspect().phase, 'failed');
            assert.equal(sdk.initialize(), starting);
        } else {
            const closing = sdk.close();
            assert.equal(sdk.inspect().phase, 'closing');
            assert.equal(init.aborted, true);
            init.resolve();
            await assert.rejects(starting, { code: 'FORGE_SCOPE_DISPOSED' });
            await closing;
        }
        await dispose();
        assert.equal(sdk.inspect().phase, 'closed');
        await assert.rejects(sdk.initialize(), { code: 'FORGE_SCOPE_DISPOSED' });
        assert.deepEqual(sdk.inspect().requests, { pending: 0, physical: 0 });
        assert.deepEqual(scenario.inspect(), []);
    }
});

it('distinguishes logical cancellation from physical completion across consent changes and stale responses', async () => {
    const scenario = createSdkScenario();
    const { sdk, owner, privacy, dispose } = createSession(scenario.adapter);
    await sdk.initialize();
    const before = owner.inspect().cleanupCount;
    const first = sdk.auth.login(owner);
    await Promise.resolve();
    const stale = scenario.pending('login');
    privacy.declineConsent();
    await assert.rejects(first, { code: 'FORGE_PRIVACY_BLOCKED' });
    assert.deepEqual(sdk.inspect().requests, { pending: 0, physical: 1 });
    assert.equal(stale.aborted, true);
    privacy.grantConsent();
    const second = sdk.auth.login(owner);
    await Promise.resolve();
    const current = scenario.pending('login', 1);
    const credential = { kind: 'platform', provider: 'simulation', simulated: true } as const;
    current.resolve({ ...credential, code: 'new' });
    stale.resolve({ ...credential, code: 'late' });
    assert.deepEqual(await second, { ...credential, code: 'new' });
    assert.deepEqual(sdk.inspect().requests, { pending: 0, physical: 0 });
    assert.equal(owner.inspect().cleanupCount, before);
    await dispose();
});

it('keeps one fullscreen reservation until host dismissal despite stale, duplicate and out-of-order callbacks', async () => {
    const scenario = createSdkScenario();
    const areas: (number | null)[] = [];
    const { sdk, owner, privacy, dispose } = createSession({
        ...scenario.adapter,
        banner: () => ({
            setBottomSpace(area) {
                areas.push(area);
            },
            async dispose() {},
        }),
    });
    await sdk.initialize();
    sdk.ads.mountBanner('banner', owner).setBottomSpace(0.8);
    assert.equal(sdk.inspect().banners.mounted, 1);
    const first = sdk.ads.showInterstitial('interstitial', owner);
    const snapshot = sdk.inspect().fullscreen;
    assert.deepEqual(snapshot, { id: 1, kind: 'interstitial', phase: 'loading' });
    assert.deepEqual(areas, [0.8, null]);
    await assert.rejects(sdk.ads.showInterstitial('interstitial', owner), { code: 'SDK_BUSY' });
    const stale = scenario.pending('interstitial');
    stale.shown();
    stale.shown();
    assert.equal(snapshot.phase, 'loading');
    assert.equal(sdk.inspect().fullscreen.phase, 'showing');
    assert.equal((await sdk.ads.showRewarded('reward', owner)).status, 'busy');
    privacy.declineConsent();
    await assert.rejects(first, { code: 'FORGE_PRIVACY_BLOCKED' });
    privacy.grantConsent();
    assert.equal(sdk.inspect().fullscreen.phase, 'cancelling');
    await assert.rejects(sdk.ads.showInterstitial('interstitial', owner), { code: 'SDK_BUSY' });
    assert.equal(areas.at(-1), null);
    stale.resolve({ shown: true });
    await turn();
    assert.equal(sdk.inspect().fullscreen.phase, 'idle');
    assert.equal(areas.at(-1), 0.8);
    const next = sdk.ads.showRewarded('reward', owner);
    await Promise.resolve();
    const ad = scenario.pending('rewarded');
    stale.shown();
    stale.reject(Error('stale'));
    assert.deepEqual(sdk.inspect().fullscreen, { id: 2, kind: 'rewarded', phase: 'loading' });
    ad.shown();
    assert.equal(sdk.inspect().rewarded, 'showing');
    privacy.declineConsent();
    assert.equal((await next).status, 'failed');
    assert.equal(ad.aborted, true);
    assert.equal(sdk.inspect().rewarded, 'settling');
    assert.equal(sdk.inspect().fullscreen.phase, 'cancelling');
    ad.resolve({ status: 'completed', completedCount: 1, simulated: true });
    await turn();
    assert.equal(sdk.inspect().lastRewardedCompletedAt, 0);
    assert.equal(sdk.inspect().rewarded, 'idle');
    assert.equal(sdk.fullscreenBusy, false);
    await dispose();
    assert.deepEqual(sdk.inspect().banners, { mounted: 0, cleaning: 0, failures: 0 });
});

it('waits for a real interstitial close and asynchronous cleanup even if the page was closed', async () => {
    let close!: () => void, release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
        release = resolve;
    });
    let destroys = 0;
    const { sdk, dispose } = createSession(
        createMiniGameSdkAdapter('wechat', {
            createInterstitialAd: () => ({
                async load() {},
                async show() {},
                onClose(callback) {
                    close = callback;
                },
                offClose() {},
                onError() {},
                offError() {},
                destroy() {
                    destroys++;
                    return cleanup;
                },
            }),
        }),
    );
    await sdk.initialize();
    const page = new Scope();
    const task = sdk.ads.showInterstitial('interstitial', page);
    await turn();
    assert.equal(sdk.inspect().fullscreen.phase, 'showing');
    page.dispose();
    await assert.rejects(task, { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(destroys, 0);
    close();
    close();
    await turn();
    assert.equal(destroys, 1);
    assert.equal(sdk.inspect().fullscreen.phase, 'cancelling');
    const closing = sdk.close();
    await turn();
    assert.equal(sdk.inspect().phase, 'closing');
    release();
    await closing;
    assert.equal(sdk.inspect().phase, 'closed');
    assert.equal(sdk.fullscreenBusy, false);
    await dispose();
});

const options: GamePaymentOptions = {
    mode: 'game',
    env: 0,
    goodType: 2,
    orderAmount: 10,
    goodName: 'item',
    currencyType: 'CNY',
    platform: 'android',
    zoneId: '1',
    customId: 'order-1',
    extraInfo: '',
};

async function paymentSession(driver: Partial<ChannelPurchaseDriver> = {}) {
    const scenario = createSdkScenario();
    const session = createSession(scenario.adapter);
    await session.sdk.initialize();
    const data = new Map<string, string>();
    const journal = TransactionalPersistStore.open(
        {
            getItem: (key) => data.get(key) ?? null,
            setItem: (key, value) => data.set(key, value),
            removeItem: (key) => data.delete(key),
        },
        'scenario:',
    );
    const store = journal.openLedger({
        ledgerId: 'test',
        initialState: () => 0,
        validateState: (n): n is number => typeof n === 'number',
    });
    const verified: (string | undefined)[] = [];
    const finished: string[] = [];
    let handle!: ChannelCashier;
    const purchases = session.sdk.createPurchases<number, number>({
        store,
        channel: 'scenario',
        recipientId: 'recipient',
        driver: {
            async requestPayment(_orderId, _productId, cashier) {
                handle = cashier;
                await cashier.checkSession();
                await cashier.requestPlatformPayment(options);
                return { status: 'paid', channelToken: 'from-channel' };
            },
            queryUnfinishedTransactions: async () => [],
            async finishTransaction(_id, token) {
                finished.push(token);
            },
            ...driver,
        },
        async verifyWithServer(_id, _productId, token) {
            verified.push(token);
            return { status: 'valid', recipientId: 'recipient' };
        },
        applyGrant: (balance, delta) => balance + delta,
        buildFallbackPayload: () => 0,
    });
    return { ...session, scenario, purchases, store, verified, finished, handle: () => handle };
}

it('saves a late cashier ticket for verified recovery, blocks duplicate requests and shares fullscreen with ads', async () => {
    const { sdk, owner, privacy, dispose, scenario, purchases, store, verified, finished, handle } =
        await paymentSession();
    const ad = sdk.ads.showInterstitial('interstitial', owner);
    assert.equal((await purchases.purchase('blocked', 'item', 2)).status, 'busy');
    assert.equal(store.getReceipt('blocked'), undefined);
    scenario.pending('interstitial').resolve({ shown: true });
    await ad;
    const purchase = purchases.purchase('order-1', 'item', 5);
    await turn();
    assert.equal(sdk.inspect().fullscreen.kind, 'cashier');
    assert.equal(sdk.inspect().fullscreen.phase, 'showing');
    assert.throws(() => handle().requestPlatformPayment(options), { code: 'SDK_CASHIER_EXPIRED' });
    assert.equal(scenario.inspect().length, 1);
    await assert.rejects(sdk.ads.showInterstitial('interstitial', owner), { code: 'SDK_BUSY' });
    privacy.declineConsent();
    assert.equal((await purchase).status, 'pending-recovery');
    assert.equal(sdk.inspect().fullscreen.phase, 'cancelling');
    scenario.pending('payment').resolve({ status: 'returned' });
    await turn();
    assert.equal(sdk.fullscreenBusy, false);
    assert.equal(store.getState(), 0);
    assert.deepEqual(verified, []);
    privacy.grantConsent();
    assert.equal(await purchases.recoverPendingOrders(), 1);
    assert.equal(await purchases.recoverPendingOrders(), 0);
    assert.equal((await purchases.purchase('order-1', 'item', 5)).status, 'duplicate');
    assert.equal(store.getState(), 5);
    assert.deepEqual(verified, ['from-channel']);
    assert.deepEqual(finished, ['from-channel']);
    assert.equal(JSON.stringify(sdk.inspect()).includes('from-channel'), false);
    await dispose();
    store.journal.dispose();
});

it('ignores a late confirmed ticket, preserving failed acknowledgements and distinct tickets on the same order', async () => {
    for (const token of ['from-channel', 'other']) {
        for (const retry of [false, true]) {
            const attempts: string[] = [];
            let visible = true;
            const { purchases, privacy, scenario, verified, store, dispose } = await paymentSession({
                queryUnfinishedTransactions: async () =>
                    visible ? [{ orderId: 'order-1', productId: 'item', channelToken: token }] : [],
                async finishTransaction(_id, ticket) {
                    visible = false;
                    attempts.push(ticket);
                    if (retry && attempts.length === 1) throw Error('retry');
                },
            });
            const purchase = purchases.purchase('order-1', 'item', 5);
            await turn();
            privacy.declineConsent();
            assert.equal((await purchase).status, 'pending-recovery');
            privacy.grantConsent();
            await purchases.recoverPendingOrders();
            assert.deepEqual(attempts, [token]);
            scenario.pending('payment').resolve({ status: 'returned' });
            await turn();
            await purchases.recoverPendingOrders();
            await purchases.recoverPendingOrders();
            const expected = token === 'other' ? [token, 'from-channel'] : [token];
            assert.deepEqual(verified, expected);
            assert.deepEqual(attempts, retry ? [token, ...expected] : expected);
            assert.equal(store.getState(), 5);
            await dispose();
            store.journal.dispose();
        }
    }
});

it('expires delayed cashier claims and holds fullscreen for already invoked payments after an early return', async () => {
    for (const delayed of [true, false]) {
        let lateError: unknown;
        const { purchases, sdk, scenario, owner, store, dispose } = await paymentSession({
            async requestPayment(_id, _product, cashier) {
                const prepare = async () => {
                    await cashier.checkSession();
                    await Promise.resolve();
                    return options;
                };
                if (delayed) {
                    void prepare()
                        .then((opts) => cashier.requestPlatformPayment(opts))
                        .catch((e) => {
                            lateError = e;
                        });
                } else void cashier.requestPlatformPayment(options);
                return { status: 'pending-external' };
            },
        });
        const purchase = purchases.purchase('order-1', 'item', 5);
        await turn();
        if (delayed) {
            assert.match(String(lateError), /SDK_CASHIER_EXPIRED/);
            assert.deepEqual(scenario.inspect(), []);
        } else {
            await assert.rejects(sdk.ads.showInterstitial('interstitial', owner), { code: 'SDK_BUSY' });
            scenario.pending('payment').resolve({ status: 'returned' });
        }
        assert.equal((await purchase).status, 'pending-recovery');
        assert.equal(sdk.fullscreenBusy, false);
        await dispose();
        store.journal.dispose();
    }
});
