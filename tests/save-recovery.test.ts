import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    Scope,
    TransactionalPersistStore,
    PersistStore,
    acquireWebStorageWriter,
    writeDualSlot,
    effect,
    signal,
    batch,
} from '@forge/core';
import type { PersistKey, StorageBackend } from '@forge/contracts';
import { IapRecoveryMachine, type PlatformIapTransaction } from '../assets/forge/runtime/iap-recovery';

function memory() {
    const files = new Map<string, string>();
    const disk: StorageBackend = {
        getItem: (k) => files.get(k) ?? null,
        setItem: (k, v) => {
            files.set(k, v);
        },
        removeItem: (k) => {
            files.delete(k);
        },
    };
    return { disk, files };
}
const order = (orderId: string) => ({
    orderId,
    channel: 'game',
    productId: 'coins',
    payload: 10,
    applyState: (state: number) => state + 10,
});
function damagedSave() {
    const { disk, files } = memory();
    files.set('save:receipt/events/daily.001', 'invalid');
    const open = (id = 'events') =>
        TransactionalPersistStore.open({ ...disk }, 'save:').openLedger({
            ledgerId: id,
            initialState: () => 10,
            validateState: (v): v is number => typeof v === 'number',
        });
    open('events.daily').commitOrder(order('001'));
    return { files, open };
}

it('isolates a damaged archive and records independently verified delivery exactly once across restarts', () => {
    for (const delivery of ['already-granted', 'not-granted'] as const) {
        const { open, files } = damagedSave();
        const other = open('events.daily'),
            wallet = open();
        assert.equal(other.commitOrder(order('001')).status, 'duplicate');
        const snapshot = new Map(files);
        for (const action of [
            () => wallet.getReceipt('daily.001'),
            () => wallet.prepareOrder(order('daily.001')),
            () => wallet.commitOrder(order('daily.001')),
        ]) {
            assert.throws(action, { code: 'FORGE_RECEIPT_UNCERTAIN' });
        }
        assert.deepEqual(files, snapshot);
        assert.equal(wallet.commitOrder(order('new')).state, 20);
        const proof = { ledgerId: 'events', orderId: 'daily.001', delivery };
        assert.throws(() => wallet.reconcileOrder(order('daily.001'), { ...proof, ledgerId: 'other' }), {
            code: 'FORGE_RECEIPT_CONFLICT',
        });
        const expected = delivery === 'already-granted' ? 20 : 30;
        assert.equal(wallet.reconcileOrder(order('daily.001'), proof).state, expected);
        const reopened = open();
        assert.equal(reopened.reconcileOrder(order('daily.001'), proof).status, 'duplicate');
        assert.equal(reopened.commitOrder(order('daily.001')).state, expected);
        assert.equal(other.getReceipt('001')?.orderId, '001');
        assert.throws(() => reopened.reconcileOrder(order('no-collision'), proof), {
            code: 'FORGE_RECEIPT_CONFLICT',
        });
    }
});

it('recovers a single receipt from its backup and requires proof when both slots are damaged', () => {
    const { open, files } = damagedSave();
    const id = 'receipt/events/daily.002';
    open().commitOrder(order('daily.002'));
    files.set('save:' + id, 'bad');
    assert.equal(open().getReceipt('daily.002')?.orderId, 'daily.002');
    files.set('save:@backup/' + encodeURIComponent(id), 'bad');
    assert.throws(() => open().commitOrder(order('daily.002')), { code: 'FORGE_RECEIPT_UNCERTAIN' });
});

it('keeps an unconfirmed platform ticket while restoring a verified cancelled order and acknowledging it once', async () => {
    const { open } = damagedSave();
    const store = open();
    store.prepareOrder(order('cancelled'));
    store.reconcilePending(() => ({ action: 'cancel' }));
    const makeTicket = (orderId: string): PlatformIapTransaction => ({
        orderId,
        productId: 'coins',
        channelToken: orderId,
    });
    let platform = ['daily.001', 'cancelled'].map(makeTicket);
    const finished: string[] = [];
    const opts = {
        store,
        recipientId: 'a',
        channel: 'game',
        driver: {
            presentCashier: async () => {
                throw Error('unexpected cashier');
            },
            queryUnfinishedTransactions: async () => platform,
            finishTransaction: async (id: string) => {
                finished.push(id);
                platform = platform.filter((t) => t.orderId !== id);
            },
        },
        verifyWithServer: async () => ({ status: 'valid' as const, recipientId: 'a' }),
        buildFallbackPayload: () => 10,
        applyGrant: (n: number, p: number) => n + p,
    };
    const client = new IapRecoveryMachine(opts);
    assert.equal((await client.purchase('daily.001', 'coins', 10)).status, 'pending-recovery');
    assert.equal(await client.recoverPendingOrders(), 1);
    assert.deepEqual(finished, ['cancelled']);
    assert.equal(store.getState(), 20);
    store.reconcileOrder(order('daily.001'), {
        ledgerId: 'events',
        orderId: 'daily.001',
        delivery: 'already-granted',
    });
    await new IapRecoveryMachine({ ...opts, store: open() }).recoverPendingOrders();
    assert.deepEqual(finished, ['cancelled', 'daily.001']);
    assert.equal(open().getState(), 20);
});

it('acquires exclusive storage access before WAL recovery and rejects callbacks after ownership changes', async () => {
    const { disk, files } = memory();
    const key: PersistKey<number> = {
        id: 'level',
        version: 1,
        defaultValue: () => 0,
        validate: (v): v is number => typeof v === 'number',
    };
    const waiting = {
        ...disk,
        setItem: (k: string, v: string) => {
            if (!k.endsWith('@wal')) throw Error('deferred');
            disk.setItem(k, v);
        },
    };
    const seed = TransactionalPersistStore.open(waiting, 's:');
    seed.transaction(() => seed.set(key, 7));
    let held = false;
    const locks = {
        async request(_name: string, _options: unknown, use: (lock: object | null) => Promise<void> | void) {
            if (held) return use(null);
            held = true;
            try {
                await use({});
            } finally {
                held = false;
            }
        },
    } as Pick<LockManager, 'request'>;
    const first = new Scope('owner'),
        second = new Scope('contender');
    const writer = await acquireWebStorageWriter(disk, 's:', first, locks);
    const before = new Map(files);
    await assert.rejects(acquireWebStorageWriter(disk, 's:', second, locks), { code: 'FORGE_STORAGE_BUSY' });
    assert.deepEqual(files, before);
    const ordinary = first.own(new PersistStore('s:', writer));
    const tx = first.own(TransactionalPersistStore.open(writer, 's:', ordinary));
    assert.equal(tx.get(key), 7);
    assert.ok(!files.has('s:@wal'));
    ordinary.set(key, 8);
    first.dispose();
    await Promise.resolve();
    assert.throws(() => writer.removeItem('s:level'), { code: 'FORGE_STORAGE_WRITER_UNAVAILABLE' });
    const successor = await acquireWebStorageWriter(disk, 's:', second, locks);
    assert.equal(second.own(TransactionalPersistStore.open(successor, 's:')).get(key), 8);
    second.dispose();
});

it('publishes effects only after commit and preserves the business exception during a failed batch', () => {
    const { disk } = memory(),
        tx = TransactionalPersistStore.open(disk, 'x:');
    const value = signal(0),
        seen: number[] = [];
    assert.throws(
        () =>
            tx.transaction(() => {
                value.set(7);
                effect(() => {
                    seen.push(value());
                });
                throw Error('rollback');
            }),
        /rollback/,
    );
    assert.equal(seen.length, 0);
    tx.transaction(() => {
        effect(() => {
            seen.push(value());
        });
        value.set(2);
    });
    assert.deepEqual(seen, [2]);
    effect(() => {
        if (value() === 3) throw Error('observer');
    });
    assert.throws(
        () =>
            batch(() => {
                value.set(3);
                throw Error('business');
            }),
        /business/,
    );
});

it('reads a committed WAL without retrying a failing disk or disposing an independently owned preference store', () => {
    const { disk } = memory();
    let blocked = false,
        attempts = 0;
    const backend = {
        ...disk,
        setItem(key: string, value: string) {
            if (blocked && !key.endsWith('@wal')) {
                attempts++;
                throw Error('storage busy');
            }
            disk.setItem(key, value);
        },
    };
    const key: PersistKey<number> = {
        id: 'count',
        version: 1,
        validate: (v): v is number => typeof v === 'number',
        defaultValue: () => 0,
    };
    const prefs = new PersistStore('wal:', backend),
        store = TransactionalPersistStore.open(backend, 'wal:', prefs);
    blocked = true;
    store.transaction(() => store.set(key, 17));
    const previous = attempts;
    assert.ok(previous > 0);
    assert.equal(store.get(key), 17);
    assert.equal(store.read(key).status, 'loaded');
    assert.equal(store.pendingCount, 0);
    assert.equal(attempts, previous);
    blocked = false;
    store.flush();
    store.dispose();
    prefs.set(key, 23);
    prefs.flush();
    assert.equal(prefs.get(key), 23);
    prefs.dispose();
});

it('rejects a Web host without an exclusive lock provider before touching the shared disk', async () => {
    const owner = new Scope('unsupported');
    const disk: StorageBackend = {
        getItem: () => assert.fail(),
        setItem: () => assert.fail(),
        removeItem: () => assert.fail(),
    };
    await assert.rejects(acquireWebStorageWriter(disk, 'save:', owner, {} as LockManager), {
        code: 'FORGE_STORAGE_WRITER_UNAVAILABLE',
    });
    owner.dispose();
});

const countKey: PersistKey<number> = {
    id: 'count',
    version: 1,
    defaultValue: () => 0,
    validate: (v): v is number => Number.isSafeInteger(v),
};

it('rejects async receipt callbacks before invocation, including nested transactions and microtasks', async () => {
    const { disk } = memory();
    const store = TransactionalPersistStore.open(disk, 's:');
    const options = { ledgerId: 'reward', initialState: () => 0, validateState: countKey.validate };
    const ledger = store.openLedger(options);
    let invoked = false;
    const apply = async (amount: number) => {
        invoked = true;
        await Promise.resolve();
        store.set(countKey, amount);
    };
    assert.throws(
        () =>
            store.transaction(() => {
                store.set(countKey, 5);
                // @ts-expect-error 收据关联写入只允许同步回调，运行期也要在调用前拒绝。
                assert.throws(() => store.commitReceipt(ledger, order('bad'), apply), {
                    code: 'FORGE_ASYNC_FORBIDDEN',
                });
            }),
        { code: 'FORGE_ASYNC_FORBIDDEN' },
    );
    await Promise.resolve();
    assert.equal(invoked, false);
    store.flush();
    store.dispose();
    const cold = TransactionalPersistStore.open(disk, 's:');
    const reopened = cold.openLedger(options);
    assert.equal(reopened.getState(), 0);
    assert.equal(reopened.getReceipt('bad'), undefined);
    assert.equal(cold.get(countKey), 0);
    cold.dispose();
});

it('orders cached preferences, frame flushes and deletes after a cold committed WAL', () => {
    for (const next of ['get', 'set', 'remove'] as const) {
        const { disk, files } = memory();
        let blocked = true,
            frame: (() => void) | undefined;
        const backend = {
            ...disk,
            setItem(k: string, v: string) {
                if (blocked && !k.endsWith('@wal')) throw Error('target unavailable');
                disk.setItem(k, v);
            },
        };
        const prefs = new PersistStore('save:', backend, {
            scheduleEndOfFrame: (callback) => {
                frame = callback;
            },
        });
        assert.equal(prefs.get(countKey), 0);
        const oldProcess = TransactionalPersistStore.open({ ...backend }, 'save:');
        oldProcess.transaction(() => oldProcess.set(countKey, 1));
        const cold = TransactionalPersistStore.open(backend, 'save:', prefs);
        assert.equal(prefs.get(countKey), 1);
        assert.equal(cold.get(countKey), 1);
        if (next === 'set') {
            prefs.set(countKey, 2);
            assert.equal(prefs.flush().failures.length, 1);
            assert.equal(prefs.pendingCount, 1);
        } else if (next === 'remove') assert.throws(() => prefs.remove(countKey), /target unavailable/);
        assert.ok(files.has('save:@wal'));
        blocked = false;
        if (next === 'set') frame!();
        if (next === 'remove') prefs.remove(countKey);
        cold.transaction(() => {});
        const expected = next === 'get' ? 1 : next === 'set' ? 2 : 0;
        assert.equal(prefs.pendingCount, 0);
        assert.equal(prefs.get(countKey), expected);
        assert.equal(cold.get(countKey), expected);
        assert.ok(!files.has('save:@wal'));
        cold.dispose();
        assert.equal(TransactionalPersistStore.open({ ...backend }, 'save:').get(countKey), expected);
        prefs.dispose();
    }
});

it('revokes the old ledger after failed WAL disposal and reopens with all three grants accounted for', () => {
    const { disk } = memory();
    let blocked = true;
    const backend = {
        ...disk,
        setItem(k: string, v: string) {
            if (blocked && !k.endsWith('@wal')) throw Error('disk unavailable');
            disk.setItem(k, v);
        },
    };
    const schema = {
        ledgerId: 'coins',
        initialState: () => 0,
        validateState: (v: unknown): v is number => typeof v === 'number',
    };
    const grant = (ledger: ReturnType<typeof openLedger>, id: string, value: number) =>
        ledger.commitOrder({ ...order(id), payload: value, applyState: (state) => state + value });
    const openLedger = () => TransactionalPersistStore.open(backend, 's:').openLedger(schema);
    const first = openLedger();
    grant(first, 'one', 10);
    assert.throws(() => first.journal.dispose(), /disk unavailable/);
    const resumed = openLedger();
    assert.notEqual(resumed.journal, first.journal);
    assert.equal(resumed.getState(), 10);
    blocked = false;
    assert.throws(() => grant(first, 'two', 3), { code: 'FORGE_STORAGE_DISPOSED' });
    grant(resumed, 'two', 3);
    grant(resumed, 'three', 7);
    first.journal.dispose();
    resumed.journal.dispose();
    const durable = openLedger();
    assert.equal(durable.getState(), 20);
    for (const id of ['one', 'two', 'three']) assert.equal(durable.getReceipt(id)?.status, 'committed');
});

it('retains dirty preferences and the same ledger when an owned preference flush itself prevents disposal', () => {
    const { disk } = memory();
    let blocked = true;
    const backend = {
        ...disk,
        setItem(k: string, v: string) {
            if (blocked) throw Error('full');
            disk.setItem(k, v);
        },
    };
    const old = TransactionalPersistStore.open(backend, 's:');
    const schema = {
        ledgerId: 'coins',
        initialState: () => 0,
        validateState: (v: unknown): v is number => typeof v === 'number',
    };
    const ledger = old.openLedger(schema);
    old.set(countKey, 9);
    assert.throws(() => old.dispose(), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    assert.equal(TransactionalPersistStore.open(backend, 's:').openLedger(schema), ledger);
    assert.equal(old.pendingCount, 1);
    blocked = false;
    old.dispose();
    assert.equal(TransactionalPersistStore.open(backend, 's:').get(countKey), 9);
});

it('keeps a damaged WAL intact and refuses to continue from a partially replayed save', () => {
    const { disk, files } = memory();
    writeDualSlot(disk, 's:', countKey, 7, 1);
    files.set('s:@wal', '{"format":"forge-save-v2",');
    const before = new Map(files);
    assert.throws(() => TransactionalPersistStore.open(disk, 's:'), { code: 'FORGE_STORAGE_CORRUPT' });
    assert.throws(() => new PersistStore('s:', disk), { code: 'FORGE_STORAGE_CORRUPT' });
    assert.deepEqual(files, before);
});

it('replays a compact journal into both replicas after a restart, including deletes and encoded keys', () => {
    const { disk, files } = memory();
    let wal = '';
    const backend = {
        ...disk,
        setItem(key: string, value: string) {
            if (key.endsWith('@wal')) wal = value;
            disk.setItem(key, value);
        },
    };
    const nested = { ...countKey, id: 'a/b%2F:中文' };
    writeDualSlot(disk, 's:', countKey, 9, 1);
    const before = new Map(files);
    const tx = TransactionalPersistStore.open(backend, 's:');
    tx.transaction(() => {
        tx.remove(countKey);
        tx.set(nested, 21);
    });
    assert.equal(JSON.parse(JSON.parse(wal).payload).length, 2);
    const expected = new Map(files);
    files.clear();
    for (const [slot, value] of before) files.set(slot, value);
    files.set('s:@wal', wal);
    const fresh = TransactionalPersistStore.open({ ...disk }, 's:');
    assert.deepEqual(files, expected);
    assert.equal(fresh.read(countKey).status, 'defaulted');
    files.delete('s:' + nested.id);
    assert.deepEqual(fresh.read(nested), { status: 'recovered', value: 21, seq: 1 });
});

it('never returns a different schema from the pending queue or read cache', () => {
    const { disk } = memory();
    const store = new PersistStore('s:', disk, { scheduleEndOfFrame: () => {} });
    const newer = { ...countKey, version: 2 };
    store.set(newer, 3);
    assert.equal(store.read(countKey).status, 'incompatible');
    assert.throws(() => store.get(countKey), { code: 'FORGE_STORAGE_INCOMPATIBLE' });
    assert.throws(() => store.set(countKey, 4), { code: 'FORGE_STORAGE_INCOMPATIBLE' });
    assert.equal(store.flush().failures.length, 0);
    assert.throws(() => store.get(countKey), { code: 'FORGE_STORAGE_INCOMPATIBLE' });
    assert.equal(store.get(newer), 3);
    assert.throws(() => writeDualSlot(disk, 's:', newer, 7, Number.MAX_SAFE_INTEGER + 1), {
        code: 'FORGE_STORAGE_INVALID',
    });
    assert.equal(store.read(newer).status, 'loaded');
});

it('aborts the whole transaction even when an invalid nested callback is caught', () => {
    const { disk, files } = memory();
    const store = TransactionalPersistStore.open(disk, 's:');
    assert.throws(
        () =>
            store.transaction(() => {
                store.set(countKey, 5);
                assert.throws(() => store.transaction(async () => 9), { code: 'FORGE_ASYNC_FORBIDDEN' });
            }),
        { code: 'FORGE_ASYNC_FORBIDDEN' },
    );
    assert.equal(files.size, 0);
    assert.equal(store.get(countKey), 0);
});
