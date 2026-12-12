import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { StorageBackend } from '@forge/contracts';
import { createMiniGameStorageBackend, TransactionalPersistStore, writeDualSlot } from '@forge/core';

function host(budgetBytes?: number, files = new Map<string, string>()) {
    const disk = createMiniGameStorageBackend(
        {
            getStorageSync: (key) => files.get(key) ?? '',
            getStorageInfoSync: () => ({ keys: [...files.keys()] }),
            setStorageSync(key, value) {
                files.set(key, value);
            },
            removeStorageSync(key) {
                files.delete(key);
            },
        },
        { budgetBytes },
    );
    const writes = new Map<string, string>();
    const wrapper: StorageBackend = {
        storageIdentity: disk.storageIdentity,
        getItem: (key) => disk.getItem(key),
        setItem(key, value) {
            writes.set(key, value);
            disk.setItem(key, value);
        },
        removeItem: (key) => disk.removeItem(key),
    };
    return { files, disk, writes, wrapper };
}

function open(disk: StorageBackend) {
    return TransactionalPersistStore.open(disk, 'g:').openLedger({
        ledgerId: 'wallet',
        initialState: () => 0,
        validateState: (v): v is number => Number.isSafeInteger(v),
        nowMs: () => 1,
    });
}

const order = {
    orderId: 'grant:1',
    productId: '奖励',
    channel: 'local',
    payload: 1,
    applyState: (n: number) => n + 1,
};
const wal = 'g:@wal';
const overBudget = { code: 'FORGE_STORAGE_BUDGET_EXCEEDED' };

it('uses the shared index for absent replica probes and refreshes it after external changes and failed writes', () => {
    const files = new Map<string, string>();
    let reads = 0;
    const disk = createMiniGameStorageBackend({
        getStorageInfoSync: () => ({ keys: [...files.keys()] }),
        getStorageSync(key) {
            reads++;
            return files.get(key) ?? '';
        },
        setStorageSync(key, value) {
            files.set(key, value);
            throw Error('lost acknowledgement');
        },
        removeStorageSync: (key) => void files.delete(key),
    });
    const ledger = open(disk);
    const before = reads;
    for (let id = 1; id <= 100; id++) assert.equal(ledger.getReceipt('grant:' + id), undefined);
    assert.equal(reads, before);
    files.set('imported', 'restored');
    disk.invalidateIndex();
    assert.equal(disk.getItem('imported'), 'restored');
    assert.equal(disk.getItem('new'), null);
    assert.throws(() => disk.setItem('new', 'published'), /lost acknowledgement/);
    assert.equal(disk.getItem('new'), 'published');
});

it('rejects a wrapped mini-game transaction before writing a WAL that fits without its replicas', () => {
    const sample = host();
    open(sample.wrapper).commitOrder(order);
    const budget = Buffer.byteLength(wal + sample.writes.get(wal)!);
    const target = host(budget);
    const ledger = open(target.wrapper);
    assert.throws(() => ledger.commitOrder(order), overBudget);
    assert.equal(ledger.getState(), 0);
    assert.equal(ledger.getReceipt(order.orderId), undefined);
    assert.equal(ledger.journal.inspect().journalPending, false);
    assert.equal(ledger.journal.inspect().miniGame?.budgetBytes, budget);
    assert.equal(target.writes.size, 0);
    assert.equal(target.files.size, 0);
});

it('honors the wrapper during WAL replay under a lower budget and enforces the budget on the next write', () => {
    const sample = host();
    open(sample.wrapper).commitOrder(order);
    const cold = host(1, new Map([[wal, sample.writes.get(wal)!]]));
    const ledger = open(cold.wrapper);
    assert.equal(ledger.journal.inspect().journalPending, false);
    assert.equal(ledger.commitOrder(order).status, 'duplicate');
    assert.deepEqual(cold.files, sample.files);
    assert.deepEqual(cold.writes, sample.files);
    assert.throws(() => ledger.commitOrder({ ...order, orderId: 'grant:2' }), overBudget);
    assert.equal(ledger.getState(), 1);
});

it('preflights both slots of ordinary snapshots through a transparent mini-game wrapper', () => {
    const key = {
        id: 'coins',
        version: 1,
        defaultValue: () => 0,
        validate: (v: unknown): v is number => Number.isSafeInteger(v),
    };
    const sample = host();
    writeDualSlot(sample.wrapper, 'g:', key, 1, 1);
    const target = host(sample.disk.inspect().usedBytes - 1);
    assert.throws(() => writeDualSlot(target.wrapper, 'g:', key, 1, 1), overBudget);
    assert.equal(target.writes.size, 0);
    assert.equal(target.files.size, 0);
});

it('refuses a remapped WAL before writing and clears the forwarding allowance after a wrapper failure', () => {
    const target = host(10000);
    const ledger = open(target.wrapper);
    target.wrapper.setItem = (key, value) => target.disk.setItem('other:' + key, value);
    assert.throws(() => ledger.commitOrder(order), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    assert.equal(target.files.size, 0);
    assert.equal(ledger.getState(), 0);
    assert.throws(() => target.disk.setItem('other', 'x'.repeat(10000)), overBudget);
});
