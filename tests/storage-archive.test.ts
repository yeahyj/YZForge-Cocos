import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    computed,
    createMiniGameStorageBackend,
    effect,
    readDualSlot,
    signal,
    TransactionalPersistStore,
    writeDualSlot,
} from '@forge/core';
import type { StorageBackend } from '@forge/contracts';

function miniHost(files = new Map<string, string>()) {
    let scans = 0;
    const api = {
        getStorageSync: (key: string) => files.get(key) ?? '',
        getStorageInfoSync: () => {
            scans++;
            return { keys: [...files.keys()] };
        },
        setStorageSync: (key: string, value: string) => {
            files.set(key, value);
        },
        removeStorageSync: (key: string) => {
            files.delete(key);
        },
    };
    return { api, files, scans: () => scans };
}

function open(disk: StorageBackend) {
    return TransactionalPersistStore.open(disk, 'game:').openLedger({
        ledgerId: 'events',
        initialState: () => 0,
        validateState: (v): v is number => Number.isSafeInteger(v),
        nowMs: () => 100,
    });
}

function order(index: number) {
    return {
        orderId: 'grant:' + index,
        productId: 'award',
        channel: 'event',
        payload: { amount: index % 3, currency: '💵' },
        nowMs: 1000 + index,
        applyState: (balance: number) => balance + 1,
    };
}

it('shares one lazy key index, distinguishes empty values and explicitly refreshes external changes', () => {
    const { api, files, scans } = miniHost(
        new Map([
            ['a', ''],
            ['b', '奖励💵'],
        ]),
    );
    const first = createMiniGameStorageBackend(api),
        second = createMiniGameStorageBackend(api);
    assert.equal(first.getItem('b'), '奖励💵');
    assert.equal(scans(), 0);
    assert.equal(first.getItem('a'), '');
    for (let i = 0; i < 1000; i++) assert.equal(second.getItem('absent-' + i), null);
    second.setItem('empty', '');
    assert.equal(first.getItem('empty'), '');
    first.removeItem('empty');
    assert.equal(second.getItem('empty'), null);
    assert.equal(scans(), 1);
    files.set('outside', '');
    first.invalidateIndex();
    assert.equal(second.getItem('outside'), '');
    assert.equal(scans(), 2);
    const size = () => [...files].reduce((sum, [k, v]) => sum + Buffer.byteLength(k + v), 0);
    assert.equal(first.inspect().usedBytes, size());
    second.setItem('录制🎮', '未配对\ud800');
    second.setItem('a', 'one');
    first.removeItem('b');
    assert.equal(second.inspect().usedBytes, size());
    assert.equal(second.inspect().indexScans, 2);
});

it('propagates host read and listing failures, and invalidates shared size and presence after failed mutations', () => {
    const { api, files } = miniHost();
    const backend = createMiniGameStorageBackend(api);
    const fault = () => {
        throw Error('host unavailable');
    };
    const working = { ...api };
    api.getStorageSync = fault;
    assert.throws(() => backend.getItem('x'), /host unavailable/);
    api.getStorageSync = working.getStorageSync;
    api.getStorageInfoSync = fault;
    assert.throws(() => backend.getItem('x'), /host unavailable/);
    api.getStorageInfoSync = () => ({ keys: null as unknown as string[] });
    assert.throws(() => backend.getItem('x'), { code: 'FORGE_STORAGE_BACKEND_INVALID' });
    api.getStorageInfoSync = working.getStorageInfoSync;
    assert.equal(backend.inspect().usedBytes, 0);
    api.setStorageSync = (key, value) => {
        files.set(key, value);
        fault();
    };
    assert.throws(() => backend.setItem('x', ''), /host unavailable/);
    assert.equal(backend.getItem('x'), '');
    assert.equal(backend.inspect().usedBytes, 1);
    api.removeStorageSync = (key) => {
        files.delete(key);
        fault();
    };
    assert.throws(() => backend.removeItem('x'), /host unavailable/);
    assert.equal(backend.getItem('x'), null);
    assert.equal(backend.inspect().usedBytes, 0);
});

it('accounts for the WAL and both replicas before committing a budgeted purchase', () => {
    const sample = miniHost();
    let peak = 0;
    const write = sample.api.setStorageSync;
    sample.api.setStorageSync = (key, value) => {
        write(key, value);
        peak = Math.max(
            peak,
            [...sample.files].reduce((sum, [k, v]) => sum + Buffer.byteLength(k + v), 0),
        );
    };
    open(createMiniGameStorageBackend(sample.api)).commitOrder(order(1));
    const { api, files } = miniHost();
    const disk = createMiniGameStorageBackend(api, { budgetBytes: peak - 1 });
    const ledger = open(disk);
    assert.throws(() => createMiniGameStorageBackend(api, { budgetBytes: peak }), {
        code: 'FORGE_STORAGE_BUDGET_INVALID',
    });
    assert.throws(() => ledger.commitOrder(order(1)), { code: 'FORGE_STORAGE_BUDGET_EXCEEDED' });
    assert.equal(ledger.getState(), 0);
    assert.equal(ledger.getReceipt('grant:1'), undefined);
    assert.equal(files.size, 0);
    assert.equal(ledger.journal.inspect().journalPending, false);
    assert.equal(ledger.journal.inspect().miniGame?.budgetBytes, peak - 1);
    const other = miniHost();
    const loaded = open(createMiniGameStorageBackend(other.api, { budgetBytes: peak }));
    assert.equal(loaded.commitOrder(order(1)).state, 1);
    assert.deepEqual(other.files, sample.files);
});

it('keeps 1,000 distinct grants compact with one host listing, and restores every proof after restart', () => {
    const { api, files, scans } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    const records = Array.from({ length: 1000 }, (_, i) => ledger.commitOrder(order(i + 1)).receipt);
    assert.equal(ledger.archiveSegmentCount, 62);
    assert.equal(scans(), 1);
    assert.equal(files.size, 2 * (62 + 8 + 1));
    assert.equal(ledger.journal.inspect().archiveSegmentCount, 62);
    assert.equal(scans(), 1);
    const cold = open(createMiniGameStorageBackend({ ...api }));
    for (const previous of records) {
        const duplicate = cold.commitOrder(order(previous.seq));
        assert.equal(duplicate.status, 'duplicate');
        assert.deepEqual(duplicate.receipt, previous);
        assert.ok(Object.isFrozen(duplicate.receipt.payload));
    }
    assert.throws(() => cold.commitOrder({ ...order(3), payload: { amount: 10, currency: '💵' } }), {
        code: 'FORGE_RECEIPT_CONFLICT',
    });
    assert.equal(cold.getState(), 1000);
});

it('refuses an oversized ordinary snapshot before writing a partial backup', () => {
    const key = {
        id: 'n',
        version: 1,
        defaultValue: () => 0,
        validate: (n: unknown): n is number => Number.isSafeInteger(n),
    };
    const { api, files } = miniHost();
    const disk = createMiniGameStorageBackend(api, { budgetBytes: 140 });
    let calls = 0;
    api.setStorageSync = () => {
        calls++;
    };
    assert.throws(() => writeDualSlot(disk, 'game:', key, 1, 1), { code: 'FORGE_STORAGE_BUDGET_EXCEEDED' });
    assert.equal(calls, 0);
    assert.equal(files.size, 0);
});

it('recognizes an acknowledged-by-readback WAL when the host throws after writing it', (t) => {
    const { api } = miniHost();
    const errors = t.mock.method(console, 'error', () => {});
    const write = api.setStorageSync;
    api.setStorageSync = (key, value) => {
        write(key, value);
        if (key.endsWith('@wal')) throw Error('ack lost');
    };
    const ledger = open(createMiniGameStorageBackend(api));
    assert.equal(ledger.commitOrder(order(1)).state, 1);
    assert.equal(ledger.journal.inspect().journalPending, false);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(open(createMiniGameStorageBackend({ ...api })).commitOrder(order(1)).status, 'duplicate');
});

it('blocks overwrites until reopen if a failed WAL acknowledgement cannot be verified', () => {
    const { api, files } = miniHost();
    const disk = createMiniGameStorageBackend(api);
    const ledger = open(disk);
    const good = { ...api };
    api.setStorageSync = (key, value) => {
        good.setStorageSync(key, value);
        api.getStorageSync = () => {
            throw Error('offline');
        };
        throw Error('ack lost');
    };
    const unknown = { code: 'FORGE_STORAGE_COMMIT_UNKNOWN' };
    assert.throws(() => ledger.commitOrder(order(1)), unknown);
    const before = new Map(files);
    Object.assign(api, good);
    assert.equal(ledger.journal.inspect().journalPending, true);
    assert.throws(() => ledger.commitOrder(order(2)), unknown);
    assert.deepEqual(files, before);
    assert.throws(() => ledger.journal.dispose(), unknown);
    const reopened = open(disk);
    assert.equal(reopened.commitOrder(order(1)).status, 'duplicate');
    assert.equal(reopened.commitOrder(order(2)).state, 2);
});

it('retains distinct JSON identities and original timestamps when sealing pending deliveries inside one transaction', () => {
    const { api } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    const inputs = Array.from({ length: 16 }, (_, i) => ({
        ...order(i + 1),
        channel: String(i % 2),
        productId: String(i % 4),
        payload: [undefined, null, { value: 'x' }, ['x']][i % 4],
    }));
    for (const input of inputs) ledger.prepareOrder(input);
    assert.equal(ledger.journal.inspect().pendingReceiptCount, 16);
    const applied = ledger.reconcilePending((_record, balance) => ({ action: 'commit', nextState: balance + 1 }), 2000);
    assert.equal(ledger.journal.inspect().pendingReceiptCount, 0);
    const cold = open(createMiniGameStorageBackend({ ...api }));
    assert.equal(cold.archiveSegmentCount, 1);
    assert.deepEqual(
        inputs.map((input) => cold.getReceipt(input.orderId)),
        applied,
    );
});

const block = 'receipt/events/segments/grant%3A1';
const backup = 'game:@backup/' + encodeURIComponent(block);

it('isolates a surviving segment when the ledger rolls back before sealing and repairs only the verified order', () => {
    for (const missing of [undefined, 'game:' + block, backup]) {
        const { api, files } = miniHost();
        const ledger = open(createMiniGameStorageBackend(api));
        for (let i = 1; i < 16; i++) ledger.commitOrder(order(i));
        const stale = files.get('game:events')!;
        ledger.commitOrder(order(16));
        files.set('game:events', stale);
        if (missing) {
            files.delete(missing);
            files.set('game:@backup/events', stale);
        } else files.delete('game:@backup/events');
        const before = new Map(files);
        const cold = open(createMiniGameStorageBackend({ ...api }));
        for (let i = 1; i <= 16; i++) {
            assert.equal(cold.tryCommitOrder(order(i)).status, 'pending-recovery');
            assert.throws(() => cold.commitOrder(order(i)), { code: 'FORGE_RECEIPT_UNCERTAIN' });
        }
        assert.equal(cold.getState(), 15);
        assert.deepEqual(files, before);
        cold.reconcileOrder(order(16), { ledgerId: 'events', orderId: 'grant:16', delivery: 'not-granted' });
        const again = open(createMiniGameStorageBackend({ ...api }));
        assert.equal(again.getState(), 16);
        assert.equal(again.commitOrder(order(16)).status, 'duplicate');
        assert.equal(again.tryCommitOrder(order(1)).status, 'pending-recovery');
        for (const key of ['game:' + block, backup]) assert.equal(files.get(key), before.get(key));
        assert.equal(again.commitOrder(order(17)).state, 17);
    }
});

it('does not reopen a pending order over a surviving terminal receipt', () => {
    const { api, files } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    ledger.prepareOrder(order(1));
    const stale = files.get('game:events')!;
    ledger.commitOrder(order(1));
    files.set('game:events', stale);
    files.delete('game:@backup/events');
    assert.throws(() => open(createMiniGameStorageBackend({ ...api })), { code: 'FORGE_RECEIPT_UNCERTAIN' });
});

it('uses the segment backup, then fails closed on missing or damaged segments without overwriting adjacent proofs', () => {
    for (const failure of ['deleted', 'corrupt']) {
        const { api, files } = miniHost();
        const ledger = open(createMiniGameStorageBackend(api));
        for (let i = 1; i <= 16; i++) ledger.commitOrder(order(i));
        files.set('game:' + block, 'broken');
        assert.equal(ledger.commitOrder(order(3)).status, 'duplicate');
        if (failure === 'deleted') {
            files.delete('game:' + block);
            files.delete(backup);
        } else files.set(backup, 'broken');
        const cold = open(createMiniGameStorageBackend({ ...api }));
        const damaged = new Map(files);
        assert.equal(cold.tryCommitOrder(order(3)).status, 'pending-recovery');
        assert.throws(() => cold.commitOrder(order(4)), { code: 'FORGE_RECEIPT_UNCERTAIN' });
        assert.deepEqual(files, damaged);
        const evidence = { ledgerId: 'events', orderId: 'grant:3', delivery: 'already-granted' as const };
        assert.equal(cold.reconcileOrder(order(3), evidence).state, 16);
        const again = open(createMiniGameStorageBackend({ ...api }));
        assert.equal(again.reconcileOrder(order(3), evidence).status, 'duplicate');
        assert.throws(() => again.prepareOrder(order(4)), { code: 'FORGE_RECEIPT_UNCERTAIN' });
        assert.equal(files.get('game:' + block), damaged.get('game:' + block));
        assert.equal(files.get(backup), damaged.get(backup));
    }
});

it('rolls back an uncommitted seal, then replays an interrupted cleanup under a reduced budget', (t) => {
    const { api, files } = miniHost();
    const good = { ...api };
    const ledger = open(createMiniGameStorageBackend(api));
    for (let i = 1; i < 16; i++) ledger.commitOrder(order(i));
    const snapshot = new Map(files);
    api.setStorageSync = () => {
        throw Error('no WAL');
    };
    assert.throws(() => ledger.commitOrder(order(16)), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    assert.deepEqual(files, snapshot);
    assert.equal(ledger.getState(), 15);
    assert.equal(ledger.archiveSegmentCount, 0);
    api.setStorageSync = good.setStorageSync;
    const errors = t.mock.method(console, 'error', () => {});
    api.removeStorageSync = (key) => {
        good.removeStorageSync(key);
        throw Error('power loss');
    };
    assert.equal(ledger.commitOrder(order(16)).state, 16);
    assert.equal(ledger.journal.inspect().journalPending, true);
    assert.equal(errors.mock.callCount(), 1);
    assert.ok(files.has('game:@wal'));
    const cold = open(createMiniGameStorageBackend(good, { budgetBytes: 1 }));
    assert.equal(cold.journal.inspect().journalPending, false);
    assert.equal(files.size, 4);
    for (let i = 1; i <= 16; i++) assert.equal(cold.commitOrder(order(i)).status, 'duplicate');
    assert.equal(cold.getState(), 16);
});

it('preserves sparse identifiers, cancelled entries and incomplete replicas while sealing independent ranges', () => {
    const { api, files } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    ledger.prepareOrder(order(1));
    ledger.reconcilePending(() => ({ action: 'cancel' }));
    for (let i = 2; i <= 31; i++) ledger.commitOrder(order(i));
    files.set('game:@backup/' + encodeURIComponent('receipt/events/grant%3A18'), 'broken');
    ledger.commitOrder(order(32));
    assert.equal(ledger.archiveSegmentCount, 0);
    for (const start of [33, 65, 49]) {
        for (let i = start; i < start + 16; i++) ledger.commitOrder(order(i));
    }
    assert.equal(ledger.archiveSegmentCount, 3);
    for (const orderId of ['grant:01', 'grant:9007199254740993', 'segments/grant:1', 'grant:0', '%2F']) {
        assert.equal(ledger.commitOrder({ ...order(1), orderId }).status, 'committed');
    }
    const cold = open(createMiniGameStorageBackend({ ...api }));
    assert.equal(cold.getReceipt('grant:1')?.status, 'cancelled');
    assert.equal(cold.getReceipt('grant:01')?.status, 'committed');
    assert.equal(cold.getReceipt('grant:18')?.status, 'committed');
    assert.equal(cold.restoreCancelledOrder(order(1)).status, 'committed');
    for (let i = 1; i <= 80; i++) assert.equal(cold.commitOrder(order(i)).status, 'duplicate');
});

it('prefers the newest valid ledger index and receipt even if a primary slot rolls back', () => {
    const { api, files } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    for (let i = 1; i < 16; i++) ledger.commitOrder(order(i));
    const stale = files.get('game:events')!;
    ledger.commitOrder(order(16));
    files.set('game:events', stale);
    const cold = open(createMiniGameStorageBackend({ ...api }));
    assert.equal(cold.getState(), 16);
    assert.equal(cold.archiveSegmentCount, 1);
    for (const i of [3, 4]) assert.equal(cold.commitOrder(order(i)).status, 'duplicate');
    cold.prepareOrder(order(90));
    cold.reconcilePending(() => ({ action: 'cancel' }));
    const raw = 'game:receipt/events/grant%3A90';
    const cancelled = files.get(raw)!;
    cold.restoreCancelledOrder(order(90));
    files.set(raw, cancelled);
    const latest = open(createMiniGameStorageBackend({ ...api }));
    assert.equal(latest.getReceipt('grant:90')?.status, 'committed');
    assert.equal(latest.commitOrder(order(90)).status, 'duplicate');
    assert.equal(latest.getState(), 17);
});

it('refuses same-sequence conflicts in valid ledger, single and packed copies', () => {
    const a = miniHost(),
        b = miniHost();
    const left = open(createMiniGameStorageBackend(a.api));
    const right = open(createMiniGameStorageBackend(b.api));
    for (let i = 1; i <= 17; i++) {
        left.commitOrder(order(i));
        right.commitOrder({ ...order(i), channel: 'different', applyState: (balance: number) => balance + 2 });
    }
    const slot = 'game:@backup/events';
    const same = a.files.get(slot)!;
    a.files.set(slot, b.files.get(slot)!);
    assert.throws(() => open(createMiniGameStorageBackend({ ...a.api })), { code: 'FORGE_STORAGE_CORRUPT' });
    a.files.set(slot, same);
    for (const id of [block, 'receipt/events/grant%3A17']) {
        const key = 'game:@backup/' + encodeURIComponent(id);
        a.files.set(key, b.files.get(key)!);
    }
    const ledger = open(createMiniGameStorageBackend({ ...a.api }));
    for (const i of [3, 17]) assert.equal(ledger.tryCommitOrder(order(i)).status, 'pending-recovery');
    assert.equal(ledger.getState(), 17);
});

it('rolls back either initial slot when the mini-game host throws after storing it', () => {
    const key = {
        id: 'n',
        version: 1,
        defaultValue: () => 0,
        validate: (n: unknown): n is number => Number.isSafeInteger(n),
    };
    for (const target of ['game:@backup/n', 'game:n']) {
        const { api, files } = miniHost();
        const disk = createMiniGameStorageBackend(api);
        api.setStorageSync = (k, value) => {
            files.set(k, value);
            if (k === target) throw Error('ack lost');
        };
        assert.throws(() => writeDualSlot(disk, 'game:', key, 4, 1), { code: 'FORGE_STORAGE_WRITE_FAILED' });
        assert.equal(readDualSlot(disk, 'game:', key).status, 'defaulted');
        assert.equal(files.size, 0);
    }
});

it('releases order subscriptions after disposal, branch changes, and failed initial effects', () => {
    const { api } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    for (let i = 0; i < 10000; i++) {
        const id = 'test:' + i;
        effect(() => void ledger.observeReceipt(id)).dispose();
        ledger.observeReceipt(id);
    }
    assert.equal(ledger.journal.inspect().observedOrderCount, 0);
    const selected = signal('grant:1');
    const first = effect(() => void ledger.observeReceipt(selected()));
    const next = effect(() => void ledger.observeReceipt('grant:1'));
    assert.equal(ledger.observedOrderCount, 1);
    selected.set('grant:2');
    assert.equal(ledger.observedOrderCount, 2);
    first.dispose();
    next.dispose();
    assert.throws(
        () =>
            effect(() => {
                ledger.observeReceipt('bad');
                throw Error('failed');
            }),
        /failed/,
    );
    assert.equal(ledger.observedOrderCount, 0);
});

it('refreshes cold projections after missed changes without waking unrelated live subscriptions or publishing drafts', () => {
    const { api } = miniHost();
    const ledger = open(createMiniGameStorageBackend(api));
    let reads = 0;
    const project = computed(() => {
        reads++;
        return ledger.observeReceipt('grant:1')?.status;
    });
    assert.equal(project(), undefined);
    assert.equal(ledger.observedOrderCount, 0);
    ledger.commitOrder(order(2));
    assert.equal(project(), undefined);
    assert.equal(reads, 1);
    const seen: unknown[] = [];
    const listener = effect(() => void seen.push(project()));
    assert.equal(ledger.observedOrderCount, 1);
    assert.throws(
        () =>
            ledger.journal.transaction(() => {
                ledger.commitOrder(order(1));
                throw Error('rollback');
            }),
        /rollback/,
    );
    ledger.prepareOrder(order(1));
    for (let i = 3; i < 100; i++) ledger.commitOrder(order(i));
    assert.equal(reads, 2);
    listener.dispose();
    assert.equal(ledger.observedOrderCount, 0);
    ledger.commitOrder(order(1));
    for (let i = 100; i < 200; i++) ledger.commitOrder(order(i));
    const again = effect(() => void seen.push(project()));
    assert.deepEqual(seen, [undefined, 'pending', 'committed']);
    again.dispose();
    assert.equal(ledger.observedOrderCount, 0);
});
