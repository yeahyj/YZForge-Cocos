import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import type { StorageBackend } from '@forge/contracts';
import { PersistStore, TransactionalPersistStore, computeChecksum, computed, effect, writeDualSlot } from '@forge/core';
import { CurrencyId, LimitCycle, ShopItem } from '@code/shared/contracts/cfg/schema';
import { AccountStore } from '../assets/code/lobby/account/AccountStore';

function memory() {
    const files = new Map<string, string>();
    const journals: string[] = [];
    const reads = new Map<string, number>();
    const disk: StorageBackend = {
        getItem(key) {
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return files.get(key) ?? null;
        },
        setItem(key, value) {
            if (key.endsWith('@wal')) journals.push(value);
            files.set(key, value);
        },
        removeItem(key) {
            files.delete(key);
        },
    };
    return { disk, files, journals, reads };
}

function open(disk: StorageBackend, prefix = 'ledger:') {
    return TransactionalPersistStore.open(disk, prefix).openLedger({
        ledgerId: 'balance',
        initialState: () => ({ bag: { coins: 0 } }),
        validateState: (value): value is { bag: { coins: number } } =>
            typeof value === 'object' &&
            value !== null &&
            'bag' in value &&
            typeof value.bag === 'object' &&
            value.bag !== null &&
            'coins' in value.bag &&
            Number.isSafeInteger(value.bag.coins),
    });
}

const order = (orderId: string) => ({
    orderId,
    channel: 'game',
    productId: 'coins',
    payload: { value: 1 },
    applyState: (state: { bag: { coins: number } }) => ({ bag: { coins: state.bag.coins + 1 } }),
});

const count = {
    id: 'count',
    version: 1,
    defaultValue: () => 0,
    validate: (v: unknown): v is number => Number.isSafeInteger(v),
};

it('reads the committed receipt and archive index together when a cold projection refreshes during sealing', () => {
    const { disk, reads } = memory();
    const ledger = open(disk);
    for (let i = 1; i < 16; i++) ledger.commitOrder(order('grant:' + i));
    const first = computed(() => ledger.observeReceipt('grant:1')?.status);
    reads.clear();
    const version = ledger.journal.transaction(() => {
        ledger.commitOrder(order('grant:16'));
        assert.equal(ledger.archiveSegmentCount, 1);
        assert.equal(first(), 'committed');
        return first.version;
    });
    for (const [slot, n] of reads) assert.equal(n, 1, slot);
    assert.equal(first(), 'committed');
    assert.equal(first.version, version);
    assert.equal(first(), ledger.getReceipt('grant:1')?.status);
});

it('keeps earlier receipts readable while a batch resolver decides whether to seal an archive', () => {
    const ledger = open(memory().disk);
    for (let i = 1; i < 16; i++) ledger.commitOrder(order('grant:' + i));
    ledger.prepareOrder(order('grant:16'));
    ledger.prepareOrder(order('grant:17'));
    ledger.reconcilePending((_, state) => {
        assert.equal(ledger.getReceipt('grant:1')?.status, 'committed');
        assert.equal(ledger.getReceipt('grant:16')?.status, 'pending');
        return { action: 'commit', nextState: order('').applyState(state) };
    });
    assert.equal(ledger.archiveSegmentCount, 1);
    assert.equal(ledger.getState().bag.coins, 17);
});

it('keeps tentative receipts and preferences out of a committed projection on rollback', () => {
    const ledger = open(memory().disk);
    const tx = ledger.journal;
    const snapshot = computed(() => [ledger.observeReceipt('grant:1')?.status, tx.get(count)]);
    assert.throws(
        () =>
            tx.transaction(() => {
                ledger.commitOrder(order('grant:1'));
                tx.set(count, 9);
                void snapshot.version;
                assert.deepEqual(snapshot(), ['committed', 9]);
                throw Error('abort');
            }),
        /abort/,
    );
    assert.deepEqual(snapshot(), [undefined, 0]);
    assert.deepEqual(snapshot(), [ledger.getReceipt('grant:1')?.status, tx.get(count)]);
});

it('publishes to cold and live observers first attached after their orders were staged', () => {
    const ledger = open(memory().disk);
    const cold = computed(() => ledger.observeReceipt('grant:1')?.status);
    const live = computed(() => ledger.observeReceipt('grant:2')?.status);
    let runs = 0;
    const view = effect(() => {
        if (++runs === 1) {
            ledger.journal.transaction(() => {
                ledger.commitOrder(order('grant:1'));
                ledger.commitOrder(order('grant:2'));
                void cold.version;
                assert.equal(live(), 'committed');
            });
        } else live();
    });
    assert.equal(cold(), 'committed');
    assert.equal(live(), 'committed');
    assert.equal(ledger.observedOrderCount, 1);
    const afterCommit = runs;
    const other = computed(() => ledger.observeReceipt('grant:3')?.status);
    ledger.journal.transaction(() => {
        ledger.prepareOrder(order('grant:3'));
        void other.version;
    });
    assert.equal(other(), 'pending');
    assert.equal(runs, afterCommit);
    view.dispose();
    assert.equal(ledger.observedOrderCount, 0);
});

it('reserves receipt archives and all opened ledgers across handles and transactions', () => {
    const { disk, files } = memory();
    const prefs = new PersistStore('ledger:', disk, { scheduleEndOfFrame: () => {} });
    prefs.set({ ...count, id: 'balance' }, 9);
    const ledger = open(disk);
    const tx = ledger.journal;
    ledger.commitOrder(order('a'));
    assert.deepEqual(prefs.flush().flushedKeys, []);
    const before = new Map(files);
    const invalid = { code: 'FORGE_STORAGE_KEY_INVALID' };
    for (const id of ['receipt/balance/a', 'balance']) {
        const key = { ...count, id };
        for (const store of [prefs, tx]) {
            assert.throws(() => store.get(key), invalid);
            assert.throws(() => store.read(key), invalid);
            assert.throws(() => store.set(key, 1), invalid);
            assert.throws(() => store.remove(key), invalid);
        }
        assert.throws(() => tx.transaction(() => tx.remove(key)), invalid);
        assert.throws(() => tx.transaction(() => tx.set(key, 1)), invalid);
        assert.throws(() => tx.removeItem('ledger:' + id), invalid);
        assert.throws(() => tx.transaction(() => tx.removeItem('ledger:@backup/' + encodeURIComponent(id))), invalid);
        assert.throws(() => tx.setItem('ledger:' + id, files.get('ledger:balance')!), invalid);
        assert.throws(() => writeDualSlot(disk, 'ledger:', key, 9, 1), invalid);
        if (id !== 'balance')
            assert.throws(
                () =>
                    tx.openLedger({
                        ledgerId: id,
                        initialState: count.defaultValue,
                        validateState: count.validate,
                    }),
                invalid,
            );
    }
    assert.deepEqual(files, before);
    const resumed = open({ ...disk });
    assert.equal(resumed.commitOrder(order('a')).status, 'duplicate');
    assert.equal(resumed.getState().bag.coins, 1);
});

it('invalidates stale unflushed preferences when another handle commits or deletes the same key', () => {
    for (const action of ['flush', 'get', 'read', 'set', 'delete', 'abort']) {
        const { disk, files } = memory();
        const identity = {};
        const prefs = new PersistStore('s:', { ...disk, storageIdentity: identity }, { scheduleEndOfFrame: () => {} });
        const tx = TransactionalPersistStore.open({ ...disk, storageIdentity: identity }, 's:');
        prefs.set(count, 3);
        if (action === 'abort') {
            assert.throws(
                () =>
                    tx.transaction(() => {
                        tx.set(count, 4);
                        throw Error('abort');
                    }),
                /abort/,
            );
        } else tx.transaction(() => (action === 'delete' ? tx.remove(count) : tx.set(count, 4)));
        const committed = new Map(files);
        if (action === 'get') assert.equal(prefs.get(count), 4);
        if (action === 'read') assert.deepEqual(prefs.read(count), { status: 'loaded', seq: 1, value: 4 });
        if (action === 'set') prefs.set(count, 5);
        const report = prefs.flush();
        const writes = action === 'abort' || action === 'set';
        assert.deepEqual(report.flushedKeys, writes ? ['count'] : []);
        assert.equal(prefs.pendingCount, 0);
        if (!writes) assert.deepEqual(files, committed);
        const expected = action === 'delete' ? 0 : action === 'set' ? 5 : action === 'abort' ? 3 : 4;
        assert.equal(prefs.get(count), expected);
        assert.equal(tx.get(count), expected);
        assert.equal(new PersistStore('s:', { ...disk }).get(count), expected);
    }
});

it('keeps the latest set across frame queues regardless of which handle flushes first', () => {
    for (const reverse of [false, true]) {
        const { disk } = memory();
        const frame: (() => void)[] = [];
        const create = () =>
            new PersistStore(
                's:',
                { ...disk, storageIdentity: disk },
                {
                    scheduleEndOfFrame: (cb) => {
                        frame.push(cb);
                    },
                },
            );
        const a = create(),
            b = create(),
            observer = create();
        assert.equal(observer.get(count), 0);
        a.set(count, 1);
        b.set(count, 2);
        if (reverse) frame.reverse();
        frame[0]();
        assert.equal(observer.get(count), reverse ? 2 : 1);
        assert.equal(b.get(count), 2);
        assert.equal(b.pendingCount, reverse ? 0 : 1);
        frame[1]();
        for (const store of [a, b, observer, new PersistStore('s:', disk)]) {
            assert.equal(store.get(count), 2);
            assert.deepEqual(store.read(count), { status: 'loaded', seq: 2, value: 2 });
            assert.equal(store.pendingCount, 0);
        }
    }
});

it('orders interleaved preference retries and keeps later deletes and commits authoritative', () => {
    const { disk } = memory();
    let fail = false;
    const backend = {
        ...disk,
        setItem(key: string, raw: string) {
            if (fail) throw Error('full');
            disk.setItem(key, raw);
        },
    };
    const a = new PersistStore('s:', backend, { scheduleEndOfFrame() {} });
    const b = new PersistStore('s:', backend, { scheduleEndOfFrame() {} });
    const tx = TransactionalPersistStore.open(backend, 's:');
    a.set(count, 1);
    b.set(count, 2);
    a.set(count, 3);
    fail = true;
    assert.equal(a.flush().failures.length, 1);
    fail = false;
    b.flush();
    assert.equal(a.pendingCount, 1);
    a.flush();
    assert.deepEqual(tx.read(count), { status: 'loaded', seq: 3, value: 3 });
    b.set(count, 4);
    a.set(count, 5);
    b.flush();
    tx.transaction(() => tx.set(count, 6));
    assert.deepEqual(a.flush().flushedKeys, []);
    assert.equal(a.get(count), 6);
    a.set(count, 7);
    b.set(count, 8);
    a.remove(count);
    assert.deepEqual(b.flush().flushedKeys, []);
    assert.equal(tx.get(count), 0);
});

it('preserves the injected preferences order before a transaction starts', () => {
    const { disk } = memory();
    const prefs = new PersistStore('s:', disk, { scheduleEndOfFrame: () => {} });
    const tx = TransactionalPersistStore.open(disk, 's:', prefs);
    prefs.set(count, 3);
    tx.transaction(() => tx.set(count, tx.get(count) + 1));
    assert.deepEqual(prefs.read(count), { status: 'loaded', value: 4, seq: 2 });
    assert.equal(prefs.pendingCount, 0);
});

it('rejects a checksummed WAL containing invalid nested JSON before replaying any slot', () => {
    const { disk, files } = memory();
    writeDualSlot(disk, 's:', count, 17, 1);
    const envelope = (version: number, payload: string) =>
        JSON.stringify({
            format: 'forge-save-v2',
            version,
            seq: 1,
            payload,
            checksum: computeChecksum(version + ':1:' + payload),
        });
    files.set(
        's:@wal',
        envelope(
            2,
            JSON.stringify([
                ['s:other', envelope(1, '8')],
                ['s:count', envelope(1, '{')],
            ]),
        ),
    );
    const before = new Map(files);
    assert.throws(() => TransactionalPersistStore.open({ ...disk }, 's:'), { code: 'FORGE_STORAGE_CORRUPT' });
    assert.deepEqual(files, before);
});

it('keeps committed JSON immutable even in a failed callback and after reopening the ledger', () => {
    const { disk, files } = memory();
    const ledger = open(disk);
    ledger.commitOrder(order('1'));
    ledger.prepareOrder(order('2'));
    const before = new Map(files);
    for (const store of [ledger, open({ ...disk })]) {
        assert.throws(
            () =>
                store.commitOrder({
                    ...order('2'),
                    applyState: (state) => {
                        state.bag.coins += 10;
                        return state;
                    },
                }),
            TypeError,
        );
        assert.equal(store.getState().bag.coins, 1);
        assert.equal(store.getReceipt('2')?.status, 'pending');
        assert.equal(Object.isFrozen(store.getReceipt('2')?.payload), true);
        assert.equal(Object.isFrozen(store.getReceipt('1')?.payload), true);
    }
    assert.deepEqual(files, before);
});

it('rolls back both grants on same-ledger reentry', () => {
    const { disk, files } = memory();
    const ledger = open(disk);
    assert.throws(
        () =>
            ledger.commitOrder({
                ...order('1'),
                applyState: (state) => {
                    ledger.commitOrder(order('2'));
                    return state;
                },
            }),
        { code: 'FORGE_RECEIPT_REENTRANT' },
    );
    assert.equal(files.size, 0);
    ledger.prepareOrder(order('1'));
    assert.throws(
        () =>
            ledger.reconcilePending(() => {
                ledger.commitOrder(order('2'));
                return { action: 'discard' };
            }),
        { code: 'FORGE_RECEIPT_REENTRANT' },
    );
    assert.equal(ledger.getReceipt('1')?.status, 'pending');
    assert.equal(ledger.getReceipt('2'), undefined);
    assert.equal(ledger.getState().bag.coins, 0);
});

it('rejects duplicated pending order IDs and battle run IDs even in checksummed JSON', () => {
    const { disk } = memory();
    const pending = open(disk).prepareOrder(order('one'));
    const put = (id: string, value: unknown) => {
        const key = { id, version: 1, defaultValue: () => value, validate: (_v: unknown): _v is unknown => true };
        writeDualSlot(disk, 'bad:', key, value, 2);
    };
    put('balance', { lastSeq: 2, segments: [], state: { bag: { coins: 1 } }, receipts: [pending, pending] });
    assert.throws(() => open(disk, 'bad:'), { code: 'FORGE_STORAGE_CORRUPT' });
    const reward = { runId: 42, harvestedFruit: 3, earnedGold: 30 };
    put('battle.pending-rewards', [reward, { ...reward, earnedGold: 99 }]);
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'bad:'));
    assert.throws(() => account.wallet.listPendingBattles(), { code: 'FORGE_STORAGE_CORRUPT' });
});

it('reconciles mixed decisions in order and discards the entire batch when a late decision throws', () => {
    const { disk, files, journals } = memory();
    const ledger = open(disk);
    for (const id of ['1', '2', '3', '4', '5']) ledger.prepareOrder(order(id));
    const before = new Map(files);
    assert.throws(
        () =>
            ledger.reconcilePending((receipt) => {
                if (receipt.orderId === '5') throw new Error('offline');
                return { action: 'cancel' };
            }),
        /offline/,
    );
    assert.deepEqual(files, before);
    journals.length = 0;
    const committed = ledger.reconcilePending((receipt, state) => {
        if (receipt.orderId === '2') return { action: 'cancel' };
        if (receipt.orderId === '3') return { action: 'keep' };
        if (receipt.orderId === '4') return { action: 'discard' };
        return { action: 'commit', nextState: order('').applyState(state) };
    });
    assert.equal(journals.length, 1);
    assert.deepEqual(
        committed.map((row) => row.orderId),
        ['1', '5'],
    );
    const resumed = open({ ...disk });
    assert.equal(resumed.lastSeq, 9);
    assert.deepEqual(
        resumed.listPending().map((row) => row.orderId),
        ['3'],
    );
    assert.equal(resumed.getReceipt('2')?.status, 'cancelled');
    assert.equal(resumed.getReceipt('4'), undefined);
    assert.equal(resumed.commitOrder(order('5')).status, 'duplicate');
    assert.equal(resumed.getState().bag.coins, 2);
});

const [daily, featured] = JSON.parse(readFileSync('assets/res/lobby/config/shop-items.json', 'utf8'));

it('combines daily free claims with unlock rules, first bonuses and dependent goods', () => {
    const { disk } = memory();
    let today = '01';
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'), () => today);
    const first = new ShopItem(featured);
    const gift = new ShopItem({
        ...daily,
        rules: [
            ...daily.rules,
            { $type: 'RuleFirstBonus', multiplier: 3 },
            { $type: 'RuleUnlockAfter', prevGoodsId: first.id },
        ],
    });
    const next = new ShopItem({
        ...daily,
        id: 9001,
        rules: [{ $type: 'RuleUnlockAfter', prevGoodsId: gift.id }],
    });
    assert.equal(account.inspectGoods(gift).status, 'locked');
    assert.equal(account.purchase(gift).status, 'locked');
    assert.equal(account.inspectGoods(next).status, 'locked');
    assert.equal(account.purchase(first).status, 'purchased');
    assert.equal(account.inspectGoods(gift).effectiveReward.amount, 60);
    assert.deepEqual(account.purchase(gift), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 60 },
    });
    assert.equal(account.purchase(gift).status, 'limit-reached');
    assert.equal(account.inspectGoods(next).status, 'available');
    today = '02';
    assert.equal(account.inspectGoods(gift).effectiveReward.amount, 20);
    assert.equal(account.purchase(gift).status, 'purchased');
    assert.equal(account.diamonds(), 180);
    today = '01';
    assert.equal(account.purchase(gift).status, 'limit-reached');
});

it('allocates the automatic order ID and grants in one WAL write, with at most one read per slot', () => {
    const { disk, journals, reads } = memory();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    const goods = new ShopItem(featured);
    account.inspectGoods(goods);
    reads.clear();
    assert.equal(account.purchase(goods).status, 'purchased');
    assert.equal(journals.length, 1);
    for (const [slot, count] of reads) assert.equal(count, 1, slot);
    assert.equal(account.purchase(goods).status, 'insufficient-currency');
    assert.equal(journals.length, 1);
    assert.equal(account.reserveActionId(), 2);
});

it('does not restore a multi-purchase lifetime quota from a single historical receipt', () => {
    const { disk, files } = memory();
    const goods = new ShopItem({
        ...daily,
        rules: [{ $type: 'RuleLimit', cycle: LimitCycle.LIFETIME, maxCount: 2 }],
    });
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    assert.equal(account.purchase(goods, 1).status, 'purchased');
    assert.equal(account.purchase(goods, 2).status, 'purchased');
    const key = 'shop.count.life/' + goods.id;
    files.set('shop:' + key, 'bad');
    files.set('shop:@backup/' + encodeURIComponent(key), 'bad');
    const resumed = new AccountStore(TransactionalPersistStore.open({ ...disk }, 'shop:'));
    assert.equal(resumed.purchase(goods, 1).status, 'already-purchased');
    assert.equal(resumed.purchase(goods, 3).status, 'pending-recovery');
    assert.equal(resumed.diamonds(), 40);
});
