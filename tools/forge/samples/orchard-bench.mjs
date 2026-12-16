import assert from 'node:assert/strict';
import { createMiniGameStorageBackend, effect, TransactionalPersistStore } from '@forge/core';
import { ShopItem, ShopShelf, ShopCardStyle, CurrencyId } from '@code/shared/contracts/cfg/schema';
import { AccountStore } from '../../../assets/code/lobby/account/AccountStore';

export function wallet(measure) {
    const item = new ShopItem({
        id: 2001,
        title: 'x',
        subtitle: '',
        badge: '',
        shelf: ShopShelf.FEATURED,
        cardStyle: ShopCardStyle.FEATURED_BANNER,
        sort: 10,
        iconKey: 'diamond',
        payment: { $type: 'PayCurrency', currency: CurrencyId.GOLD, amount: 1 },
        reward: { currency: CurrencyId.DIAMOND, amount: 50 },
        rules: [{ $type: 'RuleFirstBonus', multiplier: 2 }],
    });
    let bytes = 0,
        wal = 0,
        reads = 0,
        walWrites = 0;
    measure('ledger.purchase.1000', () => {
        const files = new Map();
        const disk = {
            getItem(key) {
                reads++;
                return files.get(key) ?? null;
            },
            setItem(key, value) {
                bytes += Buffer.byteLength(value);
                if (key.endsWith('@wal')) {
                    wal += Buffer.byteLength(value);
                    walWrites++;
                }
                files.set(key, value);
            },
            removeItem(key) {
                files.delete(key);
            },
        };
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'bench:'));
        account.wallet.settleBattle({ runId: 0, earnedGold: 5000, harvestedFruit: 500 });
        const gold = account.gold(),
            diamonds = account.diamonds();
        bytes = wal = reads = walWrites = 0;
        for (let i = 0; i < 1000; i++) assert.equal(account.purchase(item).status, 'purchased');
        assert.deepEqual([account.gold(), account.diamonds()], [gold - 1000, diamonds + 50050]);
    });
    return {
        reads,
        bytes,
        walBytes: wal,
        walWrites,
        miniGame: [1000, 10000].map((count) => miniGamePurchases(item, count)),
        interleaved: miniGamePurchases(item, 1000, true),
    };
}

// 模拟宿主把缺键返回为空串。统计冷启动到连续购买结束期间跨桥枚举的次数、数据量与常驻容量。
function miniGamePurchases(item, purchases, interleaved = false) {
    const files = new Map();
    let scans = 0,
        names = 0,
        reads = 0,
        resident = 0,
        peak = 0,
        beforeOrder = 0,
        peakGrowth = 0;
    const bytes = (key) => (files.has(key) ? Buffer.byteLength(key) + Buffer.byteLength(files.get(key)) : 0);
    const host = {
        getStorageSync(key) {
            reads++;
            return files.get(key) ?? '';
        },
        setStorageSync(key, value) {
            resident -= bytes(key);
            files.set(key, value);
            resident += bytes(key);
            peak = Math.max(peak, resident);
            peakGrowth = Math.max(peakGrowth, resident - beforeOrder);
        },
        removeStorageSync(key) {
            resident -= bytes(key);
            files.delete(key);
        },
        getStorageInfoSync() {
            scans++;
            names += files.size;
            return { keys: [...files.keys()] };
        },
    };
    const disk = createMiniGameStorageBackend(host);
    const store = TransactionalPersistStore.open(disk, 'bench:');
    const account = new AccountStore(store);
    account.wallet.settleBattle({
        runId: 0,
        earnedGold: Math.max(5000, purchases),
        harvestedFruit: Math.max(5000, purchases),
    });
    const gold = account.gold(),
        diamonds = account.diamonds();
    reads = 0;
    peakGrowth = 0;
    const orderNumber = (n) => (interleaved ? n * 2 : n);
    for (let i = 1; i <= purchases; i++) {
        if (interleaved) {
            beforeOrder = resident;
            account.wallet.settleBattle({ runId: orderNumber(i) - 1, earnedGold: 1, harvestedFruit: 1 });
        }
        beforeOrder = resident;
        assert.equal(account.purchase(item, interleaved ? orderNumber(i) : undefined).status, 'purchased');
    }
    const expected = [gold - (interleaved ? 0 : purchases), diamonds + 50 * (purchases + 1)];
    assert.deepEqual([account.gold(), account.diamonds()], expected);
    const purchaseReads = reads;
    const { archiveSegmentCount, miniGame } = store.inspect();
    assert.equal(scans, 1);
    assert.equal(miniGame.indexScans, scans);
    assert.equal(miniGame.usedBytes, resident);
    assert.equal(archiveSegmentCount, interleaved ? 0 : Math.floor(purchases / 16));
    const valueBytes = [...files.values()].reduce((total, raw) => total + Buffer.byteLength(raw), 0);
    assert.equal(
        miniGame.usedBytes,
        [...files.keys()].reduce((total, key) => total + Buffer.byteLength(key), valueBytes),
    );
    const metrics = {
        purchases,
        battleRewards: interleaved ? purchases : 0,
        purchaseReads,
        keyListScans: scans,
        returnedKeyNames: names,
        storedKeys: files.size,
        valueBytes,
        keyValueBytes: miniGame.usedBytes,
        peakKeyValueBytes: peak,
        peakOrderGrowthBytes: peakGrowth,
        archiveSegmentCount,
    };
    store.dispose();
    const reopened = TransactionalPersistStore.open(createMiniGameStorageBackend({ ...host }), 'bench:');
    const restored = new AccountStore(reopened);
    for (const n of [1, Math.floor(purchases / 2), purchases])
        assert.equal(restored.purchase(item, orderNumber(n)).status, 'already-purchased');
    assert.deepEqual([restored.gold(), restored.diamonds()], expected);
    if (purchases === 10000) {
        const ledger = restored.wallet.receipts;
        for (let n = 1; n <= purchases; n++) effect(() => void ledger.observeReceipt('shop.order:' + n)).dispose();
        metrics.observedOrdersAfterDispose = ledger.observedOrderCount;
        assert.equal(metrics.observedOrdersAfterDispose, 0);
    }
    reopened.dispose();
    return metrics;
}
