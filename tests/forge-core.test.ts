import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defineRedDotKey, type PersistKey, type StorageBackend } from '@forge/contracts';
import {
    ForgeError,
    CalendarClock,
    SystemClockDriver,
    PersistStore,
    RedDotEngine,
    Scope,
    TransactionalPersistStore,
    batch,
    computed,
    createMiniGameStorageBackend,
    effect,
    parseLubanTable,
    requireLubanRow,
    signal,
} from '@forge/core';
import { Tables, TbShopItems } from '@code/shared/contracts/cfg/schema';

function createMemoryStorage(): { backend: StorageBackend; writes: () => number } {
    const map = new Map<string, string>();
    let writeCount = 0;
    return {
        backend: {
            getItem: (key) => map.get(key) ?? null,
            setItem: (key, value) => {
                writeCount += 1;
                map.set(key, value);
            },
            removeItem: (key) => {
                map.delete(key);
            },
        },
        writes: () => writeCount,
    };
}

describe('Forge Next Core Primitives & Luban Helpers', () => {
    it('tracks reactive signals, batching, and scope-owned effects without leaks', () => {
        const count = signal(2);
        const doubled = computed(() => count() * 2);
        const observed: number[] = [];
        const scope = new Scope('test');

        effect(() => {
            observed.push(doubled());
        }, scope);
        assert.deepEqual(observed, [4]);

        batch(() => {
            count.set(3);
            count.set(5);
        });
        assert.deepEqual(observed, [4, 10]);

        scope.dispose();
        count.set(9);
        assert.deepEqual(observed, [4, 10]);
    });

    it('shares a wallet across adapters to the same mini-game disk and recovers both grants', () => {
        const files = new Map<string, string>();
        const host = {
            getStorageSync: (key: string) => files.get(key) ?? '',
            setStorageSync: (key: string, value: string) => {
                files.set(key, value);
            },
            removeStorageSync: (key: string) => {
                files.delete(key);
            },
            getStorageInfoSync: () => ({ keys: [...files.keys()] }),
        };
        const open = () => TransactionalPersistStore.open(createMiniGameStorageBackend(host), 'player:');
        const ledger = {
            ledgerId: 'wallet',
            initialState: () => 0,
            validateState: (n: unknown): n is number => typeof n === 'number',
        };
        const first = open(),
            other = open();
        const a = first.openLedger(ledger),
            b = other.openLedger(ledger);
        const award = (orderId: string, payload: number) => ({
            orderId,
            payload,
            channel: 'earned',
            productId: 'coin',
            applyState: (n: number) => n + payload,
        });
        a.commitOrder(award('first', 10));
        b.commitOrder(award('second', 20));
        assert.equal(a.state(), 30);
        first.dispose();
        const recovered = open().openLedger(ledger);
        assert.equal(recovered.getState(), 30);
        assert.equal(recovered.getReceipt('second')?.status, 'committed');
        assert.equal(recovered.commitOrder(award('first', 10)).status, 'duplicate');
        assert.equal(recovered.getState(), 30);
    });

    it('isolates computed versions from rolled-back drafts and preserves transactional observers', () => {
        const tx = TransactionalPersistStore.open(createMemoryStorage().backend, 'signal:');
        const n = signal(1),
            twice = computed(() => n() * 2);
        let version = -1;
        assert.throws(
            () =>
                tx.transaction(() => {
                    n.set(3);
                    assert.equal(twice.peek(), 6);
                    version = twice.version;
                    assert.equal(twice(), 6);
                    throw new Error('abort');
                }),
            /abort/,
        );
        assert.deepEqual([n(), twice(), twice.version], [1, 2, version]);
        const seen: number[] = [];
        const sub = effect(() => {
            seen.push(tx.transaction(() => twice()));
        });
        const other = signal(0);
        const tracked: number[] = [];
        const subWithWrites = effect(() => {
            tx.transaction(() => {
                other.update((value) => value + 1);
                tracked.push(twice());
            });
        });
        n.set(4);
        assert.deepEqual(seen, [2, 8]);
        assert.deepEqual(tracked, [2, 8]);
        sub.dispose();
        subWithWrites.dispose();
        tx.dispose();
    });

    it('reuses PersistStore child namespaces and flushes descendants recursively', () => {
        const { backend, writes } = createMemoryStorage();
        const pendingTasks: Array<() => void> = [];
        const root = new PersistStore('yzforge:', backend, {
            scheduleEndOfFrame: (cb) => {
                pendingTasks.push(cb);
            },
        });

        const key: PersistKey<number> = {
            id: 'step',
            version: 1,
            defaultValue: () => 0,
            validate: (v): v is number => typeof v === 'number',
        };

        const childA = root.in('tutorial:');
        const childB = root.in('tutorial:');
        assert.equal(childA, childB);

        childA.set(key, 7);
        assert.equal(childB.get(key), 7);
        assert.equal(writes(), 0);

        root.flush();
        assert.ok(writes() > 0);

        const reloaded = new PersistStore('yzforge:', backend).in('tutorial:');
        assert.equal(reloaded.get(key), 7);
        assert.equal(pendingTasks.length, 1);
    });

    it('commits TransactionalPersistStore receipts atomically and deduplicates replays', () => {
        const { backend } = createMemoryStorage();
        const openWallet = () => {
            const tx = TransactionalPersistStore.open(backend, 'yzforge:');
            const ledger = tx.openLedger<{ diamonds: number }>({
                ledgerId: 'wallet',
                version: 1,
                initialState: () => ({ diamonds: 0 }),
                validateState: (raw): raw is { diamonds: number } =>
                    Boolean(raw && typeof (raw as { diamonds?: unknown }).diamonds === 'number'),
            });
            return { tx, ledger };
        };

        const first = openWallet();
        const r1 = first.tx.commitReceipt(first.ledger, {
            orderId: 'iap-1001',
            channel: 'wechat',
            productId: 'gem_1300',
            payload: 1300,
            applyState: (s) => ({ diamonds: s.diamonds + 1300 }),
        });
        assert.equal(r1.status, 'committed');
        assert.equal(first.ledger.getState().diamonds, 1300);

        const restarted = openWallet();
        const dup = restarted.tx.commitReceipt(restarted.ledger, {
            orderId: 'iap-1001',
            channel: 'wechat',
            productId: 'gem_1300',
            payload: 1300,
            applyState: (s) => ({ diamonds: s.diamonds + 1300 }),
        });
        assert.equal(dup.status, 'duplicate');
        assert.equal(restarted.ledger.getState().diamonds, 1300);
    });

    it('compares JSON receipt contents across prepare, commit and restart while retaining genuine conflicts', () => {
        const { backend } = createMemoryStorage();
        const open = () => {
            const tx = TransactionalPersistStore.open(backend, 'identity:');
            const ledger = tx.openLedger({
                ledgerId: 'inventory',
                initialState: () => 0,
                validateState: (s): s is number => typeof s === 'number',
            });
            return { tx, ledger };
        };
        const first = open();
        const order = { orderId: 'order-1', channel: 'store', productId: 'offer' };
        const original = { items: [1, 2], detail: { count: 1, color: 'red' } };
        const reordered = { detail: { color: 'red', count: 1 }, items: [1, 2] };
        const input = structuredClone(original);
        first.ledger.prepareOrder({ ...order, payload: input });
        input.detail.count++;
        assert.throws(() => first.ledger.prepareOrder({ ...order, payload: input }), {
            code: 'FORGE_RECEIPT_CONFLICT',
        });
        assert.equal(first.ledger.prepareOrder({ ...order, payload: reordered }).status, 'pending');
        const submit = (payload: typeof original) =>
            first.tx.commitReceipt(first.ledger, { ...order, payload, applyState: (s) => s + 1 });
        assert.throws(() => submit({ ...original, items: [2, 1] }), { code: 'FORGE_RECEIPT_CONFLICT' });
        assert.equal(submit(reordered).status, 'committed');
        first.tx.dispose();
        const reopened = open();
        assert.equal(
            reopened.tx.commitReceipt(reopened.ledger, { ...order, payload: original, applyState: (s) => s + 1 })
                .status,
            'duplicate',
        );
        assert.equal(reopened.ledger.getState(), 1);
        assert.throws(() => reopened.ledger.prepareOrder({ ...order, productId: 'other', payload: original }), {
            code: 'FORGE_RECEIPT_CONFLICT',
        });
        reopened.tx.dispose();
    });

    it('advances estimated server time and rearms day changes across an offline foreground epoch', () => {
        const minute = 60_000,
            start = Date.UTC(2026, 11, 7, 23, 59);
        let wall = start - 10 * minute,
            mono = 100;
        let wake: (() => void) | undefined,
            delay = 0;
        const driver = new SystemClockDriver(
            false,
            () => mono,
            () => wall,
        );
        driver.wake = (fn, ms) => {
            wake = fn;
            delay = ms;
            return () => {
                if (wake === fn) wake = undefined;
            };
        };
        const cal = new CalendarClock(driver, { offsetMinutes: 0 }),
            scope = new Scope('calendar');
        const days: string[] = [];
        cal.onDayChange((key) => days.push(key), scope);
        cal.syncAnchor({ serverUtcMs: start, rttMs: 0 });
        assert.equal(cal.anchored, true);
        // A device clock correction while online must not change the later background duration.
        wall -= 60 * minute;
        driver.setBackground(true);
        assert.equal(wake, undefined);
        wall += 2 * minute;
        mono = 0;
        driver.setBackground(false);
        assert.equal(cal.anchored, false);
        assert.equal(cal.nowMs(), start + 2 * minute);
        assert.equal(days.length, 1);
        assert.match(days[0], /2026-12-08/);
        assert.equal(delay, 24 * 60 * minute - minute);
        mono += delay;
        wall += delay;
        assert.ok(wake);
        (wake as () => void)();
        assert.equal(days.length, 2);
        assert.match(days[1], /2026-12-09/);
        cal.syncAnchor({ serverUtcMs: start, rttMs: 0 });
        assert.equal(cal.anchored, true);
        mono += 2 * minute;
        cal.refreshBoundary();
        assert.equal(days.length, 2);
        scope.dispose();
        cal.dispose();
    });

    it('discards transaction drafts without notifying observers and isolates post-commit failures', (t) => {
        const errors = t.mock.method(console, 'error', () => {});
        const { backend } = createMemoryStorage();
        const tx = TransactionalPersistStore.open(backend, 'test:');
        const value = signal(0);
        const twice = computed(() => value() * 2);
        const seen: number[] = [];
        value.subscribe(() => {
            seen.push(value());
            throw new Error('subscriber');
        });
        assert.throws(
            () =>
                tx.transaction(() => {
                    value.set(3);
                    assert.equal(twice(), 6);
                    throw new Error('abort');
                }),
            /abort/,
        );
        assert.deepEqual([value(), twice(), seen], [0, 0, []]);
        tx.transaction(() => value.set(2));
        assert.deepEqual([twice(), seen], [4, [2]]);
        assert.equal(errors.mock.callCount(), 1);
        assert.match(String(errors.mock.calls[0].arguments[1]), /subscriber/);
        tx.dispose();
    });

    it('serializes wallet commits across handles after a deferred journal replay', (t) => {
        const errors = t.mock.method(console, 'error', () => {});
        const { backend } = createMemoryStorage();
        let locked = true;
        const disk: StorageBackend = {
            ...backend,
            setItem(key, value) {
                if (locked && !key.endsWith('@wal')) throw new Error('temporarily unavailable');
                backend.setItem(key, value);
            },
        };
        const open = (storage: StorageBackend) => {
            const tx = TransactionalPersistStore.open(storage, 'test:');
            const ledger = tx.openLedger({
                ledgerId: 'coins',
                initialState: () => 0,
                validateState: (n): n is number => typeof n === 'number',
            });
            return {
                ledger,
                pay: (amount: number) =>
                    tx.commitReceipt(ledger, {
                        orderId: String(amount),
                        channel: 'game',
                        productId: 'award',
                        payload: amount,
                        applyState: (n) => n + amount,
                    }),
            };
        };
        const a = open(disk);
        const b = open(disk);
        a.pay(10);
        locked = false;
        b.pay(20);
        assert.equal(a.pay(10).status, 'duplicate');
        const fresh = open({ ...disk }).ledger;
        assert.equal(fresh.getState(), 30);
        assert.equal(fresh.getReceipt('20')?.status, 'committed');
        assert.equal(errors.mock.callCount(), 1);
        assert.match(String(errors.mock.calls[0].arguments[1]), /temporarily unavailable/);
    });

    it('keeps receipt identity and wallet recovery consistent across independent ledger names', () => {
        const { backend } = createMemoryStorage();
        const tx = TransactionalPersistStore.open(backend, 'test:');
        const create = (name: string, storage = tx) =>
            storage.openLedger({
                ledgerId: name,
                initialState: () => 0,
                validateState: (n): n is number => typeof n === 'number',
            });
        const first = create('a.b'),
            second = create('a');
        const grant = (orderId: string) => ({
            orderId,
            channel: 'game',
            productId: 'coin',
            payload: 1,
            applyState: (n: number) => n + 1,
        });
        first.commitOrder(grant('c'));
        second.commitOrder(grant('b.c'));
        first.commitOrder(grant('next'));
        backend.setItem('test:a.b', 'damaged replica');
        const recovered = create('a.b', TransactionalPersistStore.open({ ...backend }, 'test:'));
        assert.equal(recovered.getState(), 2);
        assert.equal(recovered.commitOrder(grant('next')).status, 'duplicate');
        assert.equal(second.getReceipt('b.c')?.orderId, 'b.c');
    });

    it('recovers a live computed after its projection temporarily throws', () => {
        const n = signal(0);
        const value = computed(() => {
            if (n() === 1) throw new Error('projection');
            return n();
        });
        const seen: number[] = [];
        effect(() => {
            seen.push(value());
        });
        assert.throws(() => n.set(1), /projection/);
        n.set(2);
        assert.deepEqual(seen, [0, 2]);
    });

    it('parses Luban JsonAsset payloads, enforces requireLubanRow, and supports grouped Tables', () => {
        const mockJsonAsset = {
            json: [
                {
                    id: 1001,
                    title: '每日补给',
                    subtitle: '每日领取',
                    badge: '免费',
                    shelf: 1,
                    cardStyle: 1,
                    sort: 10,
                    iconKey: 'gift',
                    payment: { $type: 'PayFree' },
                    reward: { currency: 2, amount: 20 },
                    rules: [],
                },
            ],
        };
        const tb = parseLubanTable(TbShopItems, mockJsonAsset);
        assert.equal(requireLubanRow(tb, 1001).reward.amount, 20);
        assert.throws(
            () => requireLubanRow(tb, 9999),
            (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_CONFIG_NOT_FOUND',
        );

        const tables = new Tables((file) =>
            file === 'shop-items'
                ? mockJsonAsset.json
                : [
                      {
                          id: 101,
                          stageId: 1,
                          name: '青梅',
                          subtitle: '清甜多汁',
                          growMs: 1200,
                          goldPerFruit: 10,
                          yieldCount: 3,
                          spriteKey: 'plum',
                      },
                  ],
        );
        assert.equal(tables.TbShopItems.getDataList().length, 1);
        assert.equal(tables.TbCrops.get(101)?.name, '青梅');
    });

    it('aggregates RedDotEngine leaf signals onto parent nodes and cleans up on Scope dispose', () => {
        const rootKey = defineRedDotKey('lobby');
        const leafKey = defineRedDotKey('lobby.shop.free');
        const badge = { visible: false, text: '' };
        const engine = new RedDotEngine<{ visible: boolean; text: string }>({
            isDestroyed: () => false,
            setActive: (node, active) => {
                node.visible = active;
            },
            setLabelText: (node, text) => {
                node.text = text;
            },
        });
        const flag = signal(false);
        const scope = new Scope('ui');

        engine.defineGroup(rootKey, [leafKey]);
        engine.bindSignal(leafKey, flag, scope);
        engine.bindNode(rootKey, badge, scope);
        assert.equal(badge.visible, false);

        flag.set(true);
        assert.equal(badge.visible, true);

        scope.dispose();
        assert.equal(engine.signalOf(rootKey)(), 0);
    });
});
