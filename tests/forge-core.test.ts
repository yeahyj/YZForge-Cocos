import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defineRedDotKey, type PersistKey, type StorageBackend } from '@forge/contracts';
import {
    ForgeError,
    PersistStore,
    RedDotEngine,
    Scope,
    TransactionalPersistStore,
    batch,
    computed,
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

    it('reuses PersistStore child namespaces and flushes descendants recursively', () => {
        const { backend, writes } = createMemoryStorage();
        const pendingTasks: Array<() => void> = [];
        const root = new PersistStore('yzforge:', backend, {
            scheduleEndOfFrame: (cb) => pendingTasks.push(cb),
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
            const tx = new TransactionalPersistStore(backend, 'yzforge:');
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

    it('parses Luban JsonAsset payloads, enforces requireLubanRow, and supports grouped Tables', () => {
        const mockJsonAsset = {
            json: [{ id: 'daily_free', title: '每日补给', kind: 'free', costGold: 0, rewardDiamonds: 20 }],
        };
        const tb = parseLubanTable(TbShopItems, mockJsonAsset);
        assert.equal(requireLubanRow(tb, 'daily_free').rewardDiamonds, 20);
        assert.throws(
            () => requireLubanRow(tb, 'missing_id'),
            (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_CONFIG_NOT_FOUND',
        );

        const tables = new Tables((file) =>
            file === 'shop-items'
                ? mockJsonAsset.json
                : [{ id: 'plum', name: '青梅', growMs: 1200, goldPerFruit: 10, yieldCount: 3 }],
        );
        assert.equal(tables.TbShopItems.getDataList().length, 1);
        assert.equal(tables.TbCrops.get('plum')?.name, '青梅');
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
