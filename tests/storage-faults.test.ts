import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { PersistKey } from '@forge/contracts';
import { ImmediatePersistStore, PersistStore, TransactionalPersistStore } from '@forge/core';
import { FaultStorage } from './helpers/fault-storage';

const prefix = 'faults:';
const wal = prefix + '@wal';
const marker: PersistKey<number> = {
    id: 'progress',
    defaultValue: () => 0,
    version: 1,
    validate: (n): n is number => Number.isSafeInteger(n),
};
const schema = {
    ledgerId: 'credits',
    initialState: () => 0,
    validateState: marker.validate,
    nowMs: () => 10,
};
const order = (id: number) => ({
    channel: 'test',
    productId: 'unit',
    orderId: 'award:' + id,
    payload: 1,
    applyState: (balance: number) => balance + 1,
});

function open(disk: FaultStorage) {
    const tx = TransactionalPersistStore.open(disk, prefix);
    const ledger = tx.openLedger(schema);
    return { tx, ledger };
}

function prepareSeal() {
    const disk = new FaultStorage();
    const { tx, ledger } = open(disk);
    for (let id = 1; id <= 15; id++) ledger.commitOrder(order(id));
    ledger.prepareOrder(order(16));
    tx.dispose();
    return disk;
}

function deliver(disk: FaultStorage) {
    const { tx, ledger } = open(disk);
    return tx.commitReceipt(ledger, order(16), () => tx.set(marker, 1));
}

it('survives power loss immediately before and after every storage operation in a grant and segment seal', (t) => {
    t.mock.method(console, 'error', () => {});
    const start = prepareSeal();
    const completed = start.restart();
    deliver(completed);
    const published = completed.trace.findIndex((op) => op.key === wal && op.op === 'set');
    assert.ok(published > 0);
    assert.ok(completed.trace.some((op) => op.op === 'remove' && op.key.includes('receipt/')));
    for (const op of completed.trace) {
        for (const phase of ['before', 'after'] as const) {
            const disk = start.restart();
            const committed = op.index > published || (op.index === published && phase === 'after');
            disk.arm((step, point) => (step.index === op.index && point === phase ? 'crash' : undefined));
            let failed = false;
            try {
                deliver(disk);
            } catch {
                failed = true;
            }
            const label = `${phase} ${op.op} #${op.index} ${op.key}`;
            assert.equal(disk.trace.length, op.index + 1, label);
            assert.equal(failed, op.index <= published, label);
            const reboot = disk.restart();
            const { tx, ledger } = open(reboot);
            assert.deepEqual(reboot.files, committed ? completed.files : start.files, label);
            assert.equal(ledger.getState(), committed ? 16 : 15, label);
            assert.equal(ledger.archiveSegmentCount, committed ? 1 : 0, label);
            assert.equal(tx.get(marker), committed ? 1 : 0, label);
            assert.equal(deliver(reboot).status, committed ? 'duplicate' : 'committed', label);
            assert.equal(ledger.getState(), 16, label);
            for (let id = 1; id <= 16; id++) assert.equal(ledger.commitOrder(order(id)).status, 'duplicate', label);
            assert.deepEqual(reboot.files, completed.files, label);
            tx.dispose();
        }
    }
});

it('can lose power again at each recovery write or removal including the final WAL cleanup', (t) => {
    t.mock.method(console, 'error', () => {});
    const disk = prepareSeal().restart();
    disk.arm(({ op, key }, phase) => (key === wal && op === 'set' && phase === 'after' ? 'crash' : undefined));
    assert.throws(() => deliver(disk), { code: 'FORGE_STORAGE_COMMIT_UNKNOWN' });
    const expected = disk.restart();
    open(expected);
    assert.equal(expected.files.has(wal), false);
    for (const op of expected.trace.filter((call) => call.op !== 'get')) {
        for (const phase of ['before', 'after'] as const) {
            const retry = disk.restart();
            retry.arm((call, at) => (call.index === op.index && phase === at ? 'crash' : undefined));
            // Recovery reports the replay failure and keeps the journal overlay until a new process starts.
            const tx = TransactionalPersistStore.open(retry, prefix);
            assert.equal(tx.inspect().journalPending, true);
            assert.equal(retry.trace.length, op.index + 1);
            const fresh = retry.restart();
            assert.equal(deliver(fresh).status, 'duplicate');
            assert.deepEqual(fresh.files, expected.files);
        }
    }
});

it('handles a lost WAL acknowledgement followed by a failed read or concurrent replay outage', (t) => {
    t.mock.method(console, 'error', () => {});
    for (const lostRead of [true, false]) {
        const disk = new FaultStorage();
        const { tx, ledger } = open(disk);
        disk.arm(({ key, op }, phase) => {
            if (key === wal && op === 'set' && phase === 'after') return 'fail';
            if (key === wal && op === 'get' && lostRead && disk.files.has(wal)) return 'fail';
            if (key !== wal && op === 'set') return 'fail';
        });
        if (lostRead) {
            assert.throws(() => ledger.commitOrder(order(1)), { code: 'FORGE_STORAGE_COMMIT_UNKNOWN' });
            assert.equal(ledger.getState(), 0);
        } else {
            assert.equal(ledger.commitOrder(order(1)).state, 1);
            assert.equal(ledger.getReceipt('award:1')?.status, 'committed');
        }
        assert.equal(tx.inspect().journalPending, true);
        const before = new Map(disk.files);
        assert.throws(() => ledger.commitOrder(order(2)));
        assert.deepEqual(disk.files, before);
        const { ledger: resumed } = open(disk.restart());
        assert.equal(resumed.commitOrder(order(1)).status, 'duplicate');
        assert.equal(resumed.commitOrder(order(2)).state, 2);
    }
});

it('matches the reference ledger for shuffled, late, cancelled and retried orders across restarts', () => {
    let seed = 0x2c3e47;
    function roll() {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed >>> 0;
    }
    const count = 80;
    const model = new Map<number, 'pending' | 'cancelled' | 'committed'>();
    let disk = new FaultStorage();
    let { ledger } = open(disk);
    let credits = 0;
    for (let i = 0; i < 800; i++) {
        const id = 1 + (roll() % count);
        const input = order(id);
        const status = model.get(id);
        const step = roll() % 6;
        const label = `action ${i} seed ${seed} order ${id}`;
        if (step === 0) {
            disk = disk.restart();
            ledger = open(disk).ledger;
        } else if (step === 1) {
            assert.equal(ledger.prepareOrder(input).status, status ?? 'pending', label);
            if (!status) model.set(id, 'pending');
        } else if (step === 2 && status === 'pending') {
            ledger.reconcilePending((r) => (r.orderId === input.orderId ? { action: 'cancel' } : { action: 'keep' }));
            model.set(id, 'cancelled');
        } else if (step === 3 && status !== 'cancelled') {
            const before = new Map(disk.files);
            assert.throws(
                () =>
                    ledger.journal.transaction(() => {
                        ledger.commitOrder(input);
                        throw Error('abort');
                    }),
                /abort/,
            );
            assert.deepEqual(disk.files, before);
        } else {
            const outcome = status === 'cancelled' ? ledger.restoreCancelledOrder(input) : ledger.commitOrder(input);
            assert.equal(outcome.status, status === 'committed' ? 'duplicate' : 'committed', label);
            if (status !== 'committed') credits++;
            model.set(id, 'committed');
        }
        assert.equal(ledger.getState(), credits, label);
        assert.equal(ledger.getReceipt(input.orderId)?.status, model.get(id), label);
    }
    const { ledger: restored } = open(disk.restart());
    for (const [id, status] of model) assert.equal(restored.getReceipt(order(id).orderId)?.status, status);
    assert.equal(restored.getState(), credits);
});

it('flushes and releases child preferences and rejects writes from stale player handles after switching slots', () => {
    const disk = new FaultStorage();
    const prefs = new PersistStore(prefix, disk, { scheduleEndOfFrame: () => {} });
    const app = TransactionalPersistStore.open(disk, prefix, prefs);
    const first = app.in('A');
    const ledger = first.openLedger(schema);
    first.transaction(() => {
        assert.equal(app.inTransaction, true);
        assert.equal(first.inTransaction, true);
        assert.throws(() => first.in('nested'), { code: 'FORGE_STORAGE_TRANSACTION_NAMESPACE' });
    });
    assert.equal(first.inTransaction, false);
    ledger.prepareOrder(order(7));
    const previous = prefs.in('A');
    first.set(marker, 13);
    disk.arm(({ op }) => (op === 'set' ? 'fail' : undefined));
    assert.throws(() => first.dispose(), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    assert.equal(app.in('A'), first);
    assert.equal(first.pendingCount, 1);
    disk.arm();
    first.dispose();
    const next = app.in('B');
    assert.throws(() => ledger.commitOrder(order(7)), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.throws(() => previous.set(marker, 33), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.throws(() => previous.get(marker), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.throws(() => first.read(marker), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.equal(next.get(marker), 0);
    next.dispose();
    const resumed = app.in('A');
    assert.notEqual(resumed, first);
    assert.notEqual(prefs.in('A'), previous);
    assert.equal(resumed.get(marker), 13);
    assert.equal(resumed.openLedger(schema).commitOrder(order(7)).state, 1);
    app.dispose();
    prefs.dispose();
});

it('keeps shared journal state until the last handle closes, then revalidates the disk on the next open', () => {
    const disk = new FaultStorage();
    const app = TransactionalPersistStore.open(disk, prefix);
    const child = app.in('A');
    const independent = new ImmediatePersistStore(child.prefix, disk);
    child.openLedger(schema);
    disk.arm(({ op }) => (op === 'set' ? 'fail' : undefined));
    assert.throws(() => independent.set(marker, 1), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    disk.arm();
    child.dispose();
    const other = new PersistStore(child.prefix, disk);
    assert.throws(() => other.set({ ...marker, id: schema.ledgerId }, 0), { code: 'FORGE_STORAGE_KEY_INVALID' });
    other.dispose();
    independent.dispose();
    disk.files.set(child.prefix + '@wal', 'damaged');
    assert.throws(() => new PersistStore(child.prefix, disk), { code: 'FORGE_STORAGE_CORRUPT' });
    app.dispose();
});
