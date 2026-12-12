import { RewardedAdController } from '../assets/forge/runtime/rewarded-ads';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { GameSdk, standaloneGameConfig } from '@forge/runtime/channels';
import { Scope, SystemClockDriver, TransactionalPersistStore } from '@forge/core';
import { DiscreteEventClock, WaypointGraph } from '@forge/kits/simulation';
import { IapRecoveryMachine, type PlatformIapTransaction } from '../assets/forge/runtime/iap-recovery';
import { HotUpdateValidator, type HotUpdateReleaseManifest } from '../assets/forge/runtime/pal-native';
import { createHash } from 'node:crypto';

function createJournal(prefix: string) {
    const disk = new Map<string, string>();
    return TransactionalPersistStore.open(
        {
            getItem: (k) => disk.get(k) ?? null,
            setItem: (k, v) => {
                disk.set(k, v);
            },
            removeItem: (k) => {
                disk.delete(k);
            },
        },
        prefix,
    );
}

it('verifies a locally dismissed purchase, isolates a conflicting order and retries acknowledgement after restart', async () => {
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
    let unfinished: PlatformIapTransaction[] = [];
    let verified = 0,
        acknowledgements = 0,
        attempts = 0;
    const errors: string[] = [];
    const open = () => {
        const journal = TransactionalPersistStore.open({ ...disk }, 'iap:');
        const store = journal.openLedger({
            ledgerId: 'wallet',
            initialState: () => 0,
            validateState: (n): n is number => typeof n === 'number',
        });
        const machine = new IapRecoveryMachine<number, number>({
            store,
            recipientId: 'player',
            channel: 'mock',
            driver: {
                presentCashier: (use) => use(async () => ({ status: 'cancelled' })),
                queryUnfinishedTransactions: async () => unfinished,
                async finishTransaction() {
                    if (++attempts === 1) throw Error('offline');
                    acknowledgements++;
                },
            },
            verifyWithServer: async (_id, _product, token) => {
                assert.equal(token, 'native-token');
                verified++;
                return { status: 'valid', recipientId: 'player' };
            },
            applyGrant: (state, amount) => state + amount,
            buildFallbackPayload: () => 12,
            onRecoveryError: (id) => {
                errors.push(id);
            },
        });
        return { machine, store };
    };
    const first = open();
    await first.machine.purchase('conflict', 'other', 0);
    assert.equal((await first.machine.purchase('paid', 'gems', 12)).status, 'cancelled');
    unfinished = ['conflict', 'paid'].map((orderId) => ({ orderId, productId: 'gems', channelToken: 'native-token' }));
    await first.machine.recoverPendingOrders();
    assert.deepEqual(errors, ['conflict']);
    assert.equal(first.store.getState(), 12);
    first.store.reconcilePending((r) => (r.orderId === 'conflict' ? { action: 'discard' } : { action: 'keep' }));
    unfinished = [];
    const restart = open();
    await restart.machine.recoverPendingOrders();
    await restart.machine.recoverPendingOrders();
    assert.deepEqual([restart.store.getState(), verified, acknowledgements], [12, 1, 1]);
});

it('freezes group time, preserves same-tick priority and never steps backwards on fractional frames', () => {
    const clock = new DiscreteEventClock<string>();
    const events: string[] = [];
    const fire = (s: string) => {
        events.push(s);
        return true;
    };
    clock.scheduleAt(3, 'first', 0, 'held');
    clock.scheduleAt(3, 'second', 0);
    clock.setPaused('held', true);
    clock.step(10, fire);
    clock.scheduleAt(13, 'urgent', -1);
    clock.scheduleAt(13, 'last');
    assert.equal(clock.nowFor('held'), 0);
    clock.setPaused('held', false);
    clock.step(3, fire);
    assert.deepEqual(events, ['second', 'urgent', 'first', 'last']);
    clock.advance(999.9999999999999, fire);
    const now = clock.nowUs;
    clock.advance(0, fire);
    assert.equal(clock.nowUs, now);
});

it('terminates dense unreachable waypoint searches and handles zero-length ties deterministically', () => {
    const points = Array.from({ length: 12 }, (_, id) => ({
        id,
        x: 0,
        y: 0,
        adjacent: id === 11 ? [] : Array.from({ length: 11 }, (_, i) => i).filter((i) => i !== id),
    }));
    const graph = new WaypointGraph(points);
    assert.equal(graph.route(0, 11), undefined);
    assert.deepEqual(
        graph.route(0, 2)?.map((p) => p.id),
        [0, 2],
    );
    assert.deepEqual(
        graph.route(4, 4)?.map((p) => p.id),
        [4],
    );
});

it('checks native asset bytes before activation and retains the rollback release through cleanup', async () => {
    const disk = new Map<string, Uint8Array>();
    const payload = Uint8Array.of(0, 255, 254, 128);
    const digest = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
    const deleted: string[] = [];
    let downloading!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => {
        downloading = resolve;
    });
    const delayed = new Promise<void>((resolve) => {
        resume = resolve;
    });
    const validator = new HotUpdateValidator({
        clientVersion: '1.0',
        assetFormatVersion: 1,
        fs: {
            readFile: (path) => disk.get(path) ?? null,
            writeFile(path, bytes) {
                disk.set(path, bytes);
            },
            removePath(path) {
                for (const key of disk.keys()) if (key === path || key.startsWith(path + '/')) disk.delete(key);
                deleted.push(path);
            },
            listReleaseIds: () => [
                ...new Set([
                    'old',
                    ...[...disk.keys()]
                        .filter((path) => path.startsWith('hotupdate/releases/'))
                        .map((path) => path.split('/')[2]),
                ]),
            ],
        },
        downloadFile: async (id) => {
            if (id === 'three') {
                downloading();
                await delayed;
            }
            return payload;
        },
        digest,
        verifySignature: () => true,
    });
    const manifest = (id: string): HotUpdateReleaseManifest => ({
        releaseId: id,
        minClientVersion: '1.0',
        assetFormatVersion: 1,
        signature: 'test',
        bundles: [
            {
                bundle: 'game',
                version: id,
                required: true,
                files: [{ path: 'audio.bin', sizeBytes: 4, checksum: digest(payload) }],
            },
        ],
    });
    assert.equal((await validator.stageAndActivate(manifest('one'))).status, 'activated');
    validator.confirmBootHealthy();
    assert.equal((await validator.stageAndActivate(manifest('two'))).status, 'activated');
    await validator.pruneReleases();
    assert.deepEqual(
        deleted.filter((k) => k.startsWith('hotupdate/releases/')),
        ['hotupdate/releases/old'],
    );
    const revision = validator.readPointer().revision;
    const third = validator.stageAndActivate(manifest('three'));
    await started;
    assert.equal(validator.rollback().activeReleaseId, 'one');
    resume();
    assert.equal((await third).status, 'superseded');
    assert.ok(validator.readPointer().revision > revision);
    await validator.pruneReleases();
    assert.ok(!deleted.includes('hotupdate/releases/one'));
    assert.equal(validator.onBootCheck().activeReleaseId, 'one');
    assert.equal((await validator.stageAndActivate(manifest('three'))).status, 'activated');
    assert.equal((await validator.stageAndActivate(manifest('four'))).status, 'activated');
    assert.equal(validator.readPointer().previousReleaseId, 'one');
    assert.equal(validator.rollback().activeReleaseId, 'one');
});

it('keeps timed-out ads exclusive until the native presentation ends', async () => {
    let now = 0,
        wake = () => {},
        dismiss!: () => void,
        lateClose!: () => void;
    const dismissal = new Promise<void>((resolve) => {
        dismiss = resolve;
    });
    const ads = new RewardedAdController({
        showTimeoutMs: 1000,
        clock: {
            epoch: 0,
            background: false,
            continuesInBackground: false,
            deviceNowMs: () => now,
            monotonicMs: () => now,
            wake(callback) {
                wake = callback;
                return () => {};
            },
            onStateChange: () => () => {},
        },
        driver: {
            isAvailable: () => true,
            loadAndShow(_placement, callbacks) {
                lateClose = () => callbacks.onClosed(true);
                callbacks.onShown();
            },
            waitForDismissal: () => dismissal,
        },
    });
    const first = ads.show('shop');
    const stale = lateClose;
    now = 1000;
    wake();
    assert.equal((await first).status, 'timeout');
    assert.equal((await ads.show('orchard')).status, 'busy');
    dismiss();
    await dismissal;
    const second = ads.show('orchard');
    stale();
    assert.equal(ads.state.peek(), 'showing');
    lateClose();
    assert.equal((await second).status, 'completed');
    ads.dispose();
});

it('holds audio and the fullscreen slot after closing a page and aborts a shown ad when the SDK is disposed', async () => {
    const owner = new Scope('offer');
    let holds = 0,
        aborts = 0,
        dismiss!: () => void;
    const physical = new Promise<void>((resolve) => {
        dismiss = resolve;
    });
    const ads = new RewardedAdController({
        clock: new SystemClockDriver(false),
        audio: {
            acquireSuspensionHold() {
                holds++;
                return () => {
                    holds--;
                };
            },
        },
        driver: {
            isAvailable: () => true,
            waitForDismissal: () => physical,
            loadAndShow(_id, callbacks) {
                callbacks.onShown();
                return () => {
                    aborts++;
                };
            },
        },
    });
    const shown = ads.show('shop', owner);
    owner.dispose();
    assert.equal((await shown).reason, 'owner-disposed');
    assert.deepEqual([holds, aborts], [1, 0]);
    assert.equal((await ads.show('another')).status, 'busy');
    dismiss();
    await physical;
    assert.deepEqual([holds, aborts], [0, 0]);
    const second = ads.show('another');
    ads.dispose();
    assert.equal((await second).reason, 'disposed');
    assert.deepEqual([holds, aborts], [0, 1]);
});

it('connects an independent cashier through GameSdk and reuses the same verification and wallet logic', async () => {
    const owner = new Scope('platform');
    const sdk = new GameSdk({
        config: standaloneGameConfig,
        runtime: { platform: 'web', preview: false },
        owner,
        adapter: { id: 'test-adapter' },
        clock: new SystemClockDriver(false),
    });
    await sdk.initialize();
    const journal = createJournal('custom:');
    const store = journal.openLedger({
        ledgerId: 'wallet',
        initialState: () => 0,
        validateState: (n): n is number => typeof n === 'number',
    });
    const visited: string[] = [];
    let release!: () => void, entered!: () => void;
    const cashierOpen = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const close = new Promise<void>((resolve) => {
        release = resolve;
    });
    const payments = sdk.createPurchases<number, number>({
        store,
        recipientId: 'player',
        channel: 'custom',
        driver: {
            async requestPayment(orderId, productId, cashier) {
                assert.ok(sdk.fullscreenBusy);
                cashier.signal.throwIfAborted();
                visited.push('sell/' + productId);
                if (orderId === 'occupied') {
                    entered();
                    await close;
                }
                return { status: 'paid', channelToken: 'ticket-' + orderId };
            },
            queryUnfinishedTransactions: async () => [],
            async finishTransaction(_id, token) {
                visited.push('finish/' + token);
            },
        },
        async verifyWithServer(_id, _product, token) {
            visited.push('verify/' + token);
            return { status: 'valid', recipientId: 'player' };
        },
        applyGrant: (balance, amount) => balance + amount,
        buildFallbackPayload: () => 7,
    });
    assert.equal((await payments.purchase('42', 'gems', 7)).status, 'committed');
    assert.equal((await payments.purchase('42', 'gems', 7)).status, 'duplicate');
    assert.equal(store.getState(), 7);
    assert.deepEqual(visited, ['sell/gems', 'verify/ticket-42', 'finish/ticket-42']);
    assert.equal(sdk.fullscreenBusy, false);
    const occupied = payments.purchase('occupied', 'daily', 2);
    await cashierOpen;
    assert.equal((await payments.purchase('next', 'gems', 3)).status, 'busy');
    assert.equal(store.getReceipt('next'), undefined);
    release();
    assert.equal((await occupied).status, 'committed');
    assert.equal((await payments.purchase('next', 'gems', 3)).status, 'committed');
    assert.equal((await payments.purchase('next', 'gems', 3)).status, 'duplicate');
    assert.equal(store.getState(), 12);
    await sdk.close();
    owner.dispose();
    journal.dispose();
});

it('grants recovered purchases only to the server-confirmed recipient and its own ledger', async () => {
    const journal = createJournal('accounts:');
    const platform: PlatformIapTransaction[] = [];
    const finished: string[] = [],
        checked: string[] = [];
    let online = false;
    const open = (recipientId: string, ledgerId = recipientId) => {
        const store = journal.openLedger({
            ledgerId,
            initialState: () => 0,
            validateState: (v: unknown): v is number => typeof v === 'number',
        });
        const machine = new IapRecoveryMachine<number, number>({
            store,
            recipientId,
            channel: 'test',
            driver: {
                presentCashier: (use) => use(async (orderId) => ({ status: 'paid', channelToken: 'token-' + orderId })),
                queryUnfinishedTransactions: async () => platform,
                finishTransaction: async (orderId) => {
                    finished.push(recipientId + '/' + orderId);
                },
            },
            verifyWithServer: async (orderId) => {
                checked.push(recipientId + '/' + orderId);
                if (!online) return { status: 'retry-later' };
                return { status: orderId === 'void' ? 'invalid-or-cancelled' : 'valid', recipientId: 'a' };
            },
            applyGrant: (state, amount) => state + amount,
            buildFallbackPayload: () => 7,
        });
        return { store, machine };
    };
    const a = open('a'),
        b = open('b');
    assert.throws(() => open('b', 'a'), /another recipient/);
    assert.equal((await a.machine.purchase('paid', 'gold', 11)).status, 'pending-recovery');
    online = true;
    assert.equal(await b.machine.recoverPendingOrders(), 0);
    assert.deepEqual(checked, ['a/paid']);
    for (const id of ['paid', 'orphan', 'void'])
        platform.push({ orderId: id, productId: 'gold', channelToken: 'token-' + id });
    assert.equal(await b.machine.recoverPendingOrders(), 0);
    assert.deepEqual(b.store.listPending(), []);
    assert.equal(b.store.getReceipt('orphan'), undefined);
    assert.equal(b.store.getReceipt('void'), undefined);
    assert.deepEqual(finished, []);
    assert.equal(await a.machine.recoverPendingOrders(), 3);
    assert.deepEqual(
        [a.store.getState(), b.store.getState(), a.store.getReceipt('void')?.status],
        [18, 0, 'cancelled'],
    );
    assert.deepEqual(finished.sort(), ['a/orphan', 'a/paid', 'a/void']);
    journal.dispose();
});

it('evicts least recently used routes, including unreachable pairs', () => {
    const points = [0, 1, 2].map((id) => ({ id, x: id, y: 0, adjacent: id < 2 ? [id + 1] : [] }));
    const graph = new WaypointGraph(points, 2);
    const a = graph.route(0, 2),
        b = graph.route(1, 2);
    assert.equal(graph.route(0, 2), a);
    assert.equal(graph.route(2, 0), undefined);
    assert.notEqual(graph.route(1, 2), b);
    assert.deepEqual(graph.route(0, 2), a);
    const uncached = new WaypointGraph(points, 0);
    assert.notEqual(uncached.route(0, 2), uncached.route(0, 2));
});

it('keeps unknown verification decisions pending until the server confirms a valid grant', async () => {
    const journal = createJournal('verify:');
    const store = journal.openLedger({
        ledgerId: 'wallet',
        initialState: () => 0,
        validateState: (v): v is number => typeof v === 'number',
    });
    let valid = false,
        finished = 0;
    const machine = new IapRecoveryMachine<number, number>({
        store,
        recipientId: 'player',
        channel: 'test',
        driver: {
            presentCashier: (use) => use(async () => ({ status: 'paid', channelToken: 'token' })),
            queryUnfinishedTransactions: async () => [],
            async finishTransaction() {
                finished++;
            },
        },
        verifyWithServer: async () =>
            valid
                ? { status: 'valid', recipientId: 'player' }
                : JSON.parse('{"status":"processing","recipientId":"player"}'),
        applyGrant: (balance, amount) => balance + amount,
        buildFallbackPayload: () => 5,
    });
    assert.equal((await machine.purchase('order', 'coin', 5)).status, 'pending-recovery');
    assert.deepEqual([store.getState(), finished], [0, 0]);
    valid = true;
    assert.equal(await machine.recoverPendingOrders(), 1);
    assert.deepEqual([store.getState(), finished], [5, 1]);
    journal.dispose();
});
