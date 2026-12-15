import type {
    CommitOrderInput,
    PersistKey,
    PersistStoreContract,
    ReceiptCommitOutcome,
    StorageBackend,
    SyncUpdater,
} from '../contracts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from './errors.ts';
import { assertSessionStorageBackend } from './web-storage-writer.ts';
import { batch } from './signals.ts';
import { collectSignalWrites, isDraftVisible } from './signal-draft.ts';
import { NamespaceJournal } from './storage-journal.ts';
import {
    assertBusinessKey,
    hasReadValue,
    parseEnvelope,
    readDualSlot,
    writeDualSlot as writeSlots,
} from './storage-envelope.ts';
import { PersistStore, revokePreferences, transactionDraft } from './storage-preferences.ts';
import { ReceiptStore, type ReceiptStoreOptions } from './storage-receipts.ts';

import { miniGameDisk } from './storage-minigame.ts';

export { readDualSlot, computeChecksum } from './storage-envelope.ts';
export {
    createMiniGameStorageBackend,
    type MiniGameStorageApi,
    type MiniGameStorageBackend,
    type MiniGameStorageDiagnostics,
    type MiniGameStorageOptions,
} from './storage-minigame.ts';
export { PersistStore, ImmediatePersistStore, type PersistStoreOptions } from './storage-preferences.ts';
export type { ReceiptStore, ReceiptStoreOptions } from './storage-receipts';

/** 写入一份普通双槽快照。收据归档只能由账本生成。 */
export function writeDualSlot<T>(
    disk: StorageBackend,
    prefix: string,
    key: PersistKey<T>,
    value: T,
    seq: number,
): void {
    NamespaceJournal.assertSnapshotKey(disk, prefix, key.id);
    writeSlots(disk, prefix, key, value, seq);
}

let transactionOwner: symbol | undefined;
/** 本次事务将要写入的物理键值集合，null 表示删除。 */
type Writes = Map<string, string | null>;
/** 一个同步事务尚未发布的键值改动、暂存读写视图和失败原因。 */
type TransactionStage = {
    /** 本次同步事务已读取的原始槽，包括缺键。避免重复访问宿主。 */
    reads: Map<string, string | null>;
    /** 按物理键收集本次事务的修改。 */
    writes: Writes;
    /** 在回调内可见的临时存档视图。 */
    store: PersistStore;
    /** 记录嵌套事务首次失败的原因，用于放弃整次提交。 */
    abort?: { error: unknown };
};
/** 将同一命名空间下的存档和收据放入同步事务，提交成功后发布状态。 */
export class TransactionalPersistStore implements PersistStoreContract, StorageBackend {
    private readonly identity = Symbol('storage transaction');
    private readonly children = new Map<string, TransactionalPersistStore>();
    private detachParent?: () => void;
    private disposed = false;
    private closing = false;
    private stage?: TransactionStage;
    private readonly ledgers = new Map<string, { version: number; ledger: unknown }>();
    private readonly changed = new Map<string, PersistKey<unknown>>();
    private readonly journal: NamespaceJournal;

    private static readonly namespaces = new WeakMap<object, Map<string, TransactionalPersistStore>>();

    /** 按后端身份与命名空间取得共享协调器。Web 共享存储需先取得写入权。 */
    static open(disk: StorageBackend, prefix: string, ordinary?: PersistStoreContract): TransactionalPersistStore {
        assertSessionStorageBackend(disk);
        const identity = disk.storageIdentity ?? disk;
        let namespaces = this.namespaces.get(identity);
        if (!namespaces) this.namespaces.set(identity, (namespaces = new Map()));
        const existing = namespaces.get(prefix);
        if (existing && !existing.disposed) return existing;
        const coordinator = new TransactionalPersistStore(disk, prefix, ordinary);
        namespaces.set(prefix, coordinator);
        return coordinator;
    }

    private readonly ordinary: PersistStoreContract;
    private readonly ownsOrdinary: boolean;

    private constructor(
        /** 此事务命名空间所用的持久化后端。 */
        readonly disk: StorageBackend,
        /** 用于隔离此存档命名空间的物理键前缀。 */
        readonly prefix: string,
        ordinary?: PersistStoreContract,
    ) {
        this.ownsOrdinary = !ordinary;
        this.journal = NamespaceJournal.open(disk, prefix, true);
        this.ordinary = ordinary ?? new PersistStore(prefix, disk);
        try {
            this.finishCommit();
        } catch (error) {
            console.error('[Forge] Recovered journal awaits replay', error);
        }
    }

    private readonly ledgerWriter: StorageBackend = {
        getItem: (key) => this.getItem(key),
        setItem: (key, value) => this.stageWrite(key, value, true),
        removeItem: (key) => this.stageWrite(key, null, true),
    };

    private stageWrite(key: string, value: string | null, ledger = false): void {
        forgeInvariant(this.stage && this.journal.ownsSlot(key, ledger), 'FORGE_STORAGE_KEY_INVALID', key);
        if (value !== null) parseEnvelope(value, key);
        this.stage.writes.set(key, value);
    }

    private finishCommit(): void {
        this.journal.replay(this.disk);
        if (!this.stage) {
            for (const key of this.changed.values()) this.ordinary.read(key);
            this.changed.clear();
        }
    }

    /** 同一 JS 上下文是否正在执行存档事务。事务结束前不能切换玩家或释放存档。 */
    get inTransaction(): boolean {
        return transactionOwner !== undefined;
    }

    /** 在同一同步事务中执行一组修改，失败时撤销本次暂存的写入。 */
    transaction<T>(apply: () => T): T {
        if (this.stage) {
            try {
                assertSyncFunction(apply, 'TransactionalPersistStore.transaction');
                return assertSyncValue(apply(), 'TransactionalPersistStore.transaction');
            } catch (error) {
                this.stage.abort ??= { error };
                throw error;
            }
        }
        assertSyncFunction(apply, 'TransactionalPersistStore.transaction');
        this.assertWritable();
        this.finishCommit();
        // The WAL owns only this namespace. Descendant writes keep their own frame boundary.
        const previous = this.ordinary.flush(false);
        if (previous.failures.length) throw previous.failures[0].error;
        let result!: T;
        const writes: Writes = new Map();
        const store = new PersistStore(this.prefix, this, { [transactionDraft]: true, scheduleEndOfFrame: () => {} });
        const stage: TransactionStage = { writes, store, reads: new Map() };
        this.stage = stage;
        transactionOwner = this.identity;
        let publish: () => void;
        try {
            publish = collectSignalWrites(() => {
                result = assertSyncValue(apply(), 'TransactionalPersistStore.transaction');
                if (stage.abort) throw stage.abort.error;
                const report = store.flush();
                if (report.failures.length) throw report.failures[0].error;
                if (writes.size) this.journal.commit(this.disk, writes);
            });
        } catch (error) {
            this.changed.clear();
            throw error;
        } finally {
            this.stage = undefined;
            transactionOwner = undefined;
        }
        // A checksummed WAL is the commit point. Replay is retried before the next writer.
        try {
            this.finishCommit();
        } catch (error) {
            console.error('[Forge] Committed journal awaits replay', error);
        }
        try {
            batch(publish);
        } catch (error) {
            console.error('[Forge] Subscriber failed after commit', error);
        }
        return result;
    }

    /** 按账本标识打开或复用已加载的收据账本。用 validateState 定义磁盘数据的校验边界。 */
    openLedger<T>(options: ReceiptStoreOptions<T>): ReceiptStore<T> {
        this.assertWritable();
        assertBusinessKey(options.ledgerId);
        const version = options.version ?? 1;
        const existing = this.ledgers.get(options.ledgerId);
        if (existing) {
            const ledger = existing.ledger as ReceiptStore<T>;
            forgeInvariant(
                existing.version === version && options.validateState(ledger.getState()),
                'FORGE_STORAGE_INCOMPATIBLE',
                'Incompatible schema for receipt ledger ' + options.ledgerId,
            );
            return ledger;
        }
        const ledger = new ReceiptStore(this, options, this.ledgerWriter);
        this.journal.reserveLedger(options.ledgerId);
        this.ledgers.set(options.ledgerId, { version, ledger });
        return ledger;
    }

    /**
     * 把账本状态、收据和可选的关联写入放在一个事务中提交，返回首次提交或重复订单的结果。
     * 关联回调必须同步完成，不能排队异步写入或发起外部操作，事务无法撤销这些副作用。
     *
     * @example
     * ```ts
     * const result = journal.commitReceipt(ledger, {
     *     orderId, channel: 'battle', productId: 'stage_clear', payload: earnedGold,
     *     applyState: (state) => ({ ...state, gold: state.gold + earnedGold }),
     * });
     * if (result.status === 'committed') showReward(earnedGold);
     * ```
     */
    commitReceipt<T, P, R = void>(
        ledger: ReceiptStore<T>,
        input: CommitOrderInput<T, P>,
        apply?: SyncUpdater<T, R>,
    ): ReceiptCommitOutcome<T, P> {
        forgeInvariant(
            ledger.journal === this,
            'FORGE_STORAGE_TRANSACTION_NAMESPACE',
            'Receipt belongs to another store',
        );
        return this.transaction(() => {
            if (apply) assertSyncFunction(apply, 'TransactionalPersistStore.commitReceipt');
            const outcome = ledger.commitOrder(input);
            if (outcome.status === 'committed' && apply)
                assertSyncValue(apply(outcome.state), 'TransactionalPersistStore.commitReceipt');
            return outcome;
        });
    }

    private preferences(key: PersistKey<unknown>, writing = false): PersistStoreContract {
        if (writing) this.assertWritable();
        else this.assertOpen();
        const external = !(this.ordinary instanceof PersistStore);
        // 暂存区使用独立的缓存标记，第三方存储也不会自动检查当前物理后端的保留键。
        if (this.stage || external) this.journal.assertPreference(key.id);
        if (writing) {
            if (this.stage && external) this.changed.set(key.id, key);
            this.finishCommit();
        }
        return this.stage && (writing || isDraftVisible()) ? this.stage.store : this.ordinary;
    }

    private assertOpen(): void {
        forgeInvariant(
            !this.disposed && !this.closing,
            'FORGE_STORAGE_DISPOSED',
            'Storage namespace has been released',
        );
    }

    private assertWritable(): void {
        this.assertOpen();
        forgeInvariant(
            !transactionOwner || transactionOwner === this.identity,
            'FORGE_STORAGE_TRANSACTION_NAMESPACE',
            'A transaction cannot write another storage namespace',
        );
    }

    /** 本命名空间及子空间等待刷盘的键数。 */
    get pendingCount(): number {
        return (this.stage?.store ?? this.ordinary).pendingCount;
    }
    /** 汇总本命名空间的账本、回放和刷盘状态，以及可用的宿主容量统计。 */
    inspect() {
        let pendingReceiptCount = 0,
            observedOrderCount = 0,
            archiveSegmentCount = 0;
        for (const { ledger } of this.ledgers.values()) {
            const receipts = ledger as ReceiptStore<unknown>;
            pendingReceiptCount += receipts.listPending().length;
            observedOrderCount += receipts.observedOrderCount;
            archiveSegmentCount += receipts.archiveSegmentCount;
        }
        return Object.freeze({
            pendingCount: this.pendingCount,
            ledgerCount: this.ledgers.size,
            pendingReceiptCount,
            observedOrderCount,
            archiveSegmentCount,
            journalPending: this.journal.pending,
            miniGame: miniGameDisk(this.disk)?.inspect(),
        });
    }
    /** 便捷取值，普通键损坏时回退默认值，版本过新时抛错。 */
    get<T>(key: PersistKey<T>): T {
        const store = this.preferences(key);
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore)) {
            const result = readDualSlot(this, this.prefix, key);
            forgeInvariant(result.status !== 'incompatible', 'FORGE_STORAGE_INCOMPATIBLE', key.id);
            return hasReadValue(result) ? result.value : key.defaultValue();
        }
        return store.get(key);
    }
    /** 读取值与恢复状态，业务可区分缺失、损坏及版本过新。 */
    read<T>(key: PersistKey<T>) {
        const store = this.preferences(key);
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore))
            return readDualSlot(this, this.prefix, key);
        return store.read(key);
    }
    /** 事务中暂存本键，提交成功后一起发布。事务外按该协调器所用普通存储的策略写入。 */
    set<T>(key: PersistKey<T>, value: T): void {
        this.preferences(key, true).set(key, value);
    }
    /** 移除该键的主槽、备份与本地待写值。 */
    remove<T>(key: PersistKey<T>): void {
        this.preferences(key, true).remove(key);
    }
    /** 同步刷盘并返回逐键报告，传 false 只处理当前命名空间。 */
    flush(includeDescendants = true) {
        this.assertWritable();
        this.finishCommit();
        return (this.stage?.store ?? this.ordinary).flush(includeDescendants);
    }
    /** 在事务外打开子命名空间。子级拥有对应的普通偏好句柄，释放后可通过父级重新打开。 */
    in(namespace: string): TransactionalPersistStore {
        this.assertWritable();
        forgeInvariant(
            !this.stage,
            'FORGE_STORAGE_TRANSACTION_NAMESPACE',
            'Open namespaces before starting a transaction',
        );
        const existing = this.children.get(namespace);
        if (existing && !existing.disposed) return existing;
        const child = TransactionalPersistStore.open(
            this.disk,
            this.prefix + '@ns/' + encodeURIComponent(namespace) + '/',
            this.ordinary.in(namespace),
        );
        this.children.set(namespace, child);
        child.detachParent = () => this.children.delete(namespace);
        return child;
    }
    /** 会话切换前刷出普通进度。未确认的事务留待重开，其他失败仍阻止切换并保留原会话。 */
    prepareSessionClose(): void {
        this.assertWritable();
        forgeInvariant(!this.stage, 'FORGE_STORAGE_TRANSACTION_NAMESPACE', 'Cannot close during a transaction');
        if (!this.journal.requiresReopen) this.finishCommit();
        const [failure] = this.ordinary.flush().failures;
        if (failure) throw failure.error;
    }

    private revokeSession(): void {
        if (this.closing) return;
        this.closing = true;
        if (this.ordinary instanceof PersistStore) this.ordinary[revokePreferences]();
        for (const child of this.children.values()) child.revokeSession();
    }

    /** 登录已结束。先撤销整棵存档树的读写权限，最终刷盘失败时仍可重试关闭。 */
    closeSession(): void {
        if (this.disposed) return;
        forgeInvariant(!transactionOwner, 'FORGE_STORAGE_TRANSACTION_NAMESPACE', 'Cannot close during a transaction');
        this.revokeSession();
        this.dispose();
    }

    /** 释放协调器管理的存档与子命名空间。 */
    dispose(): void {
        if (this.disposed) return;
        forgeInvariant(!transactionOwner, 'FORGE_STORAGE_TRANSACTION_NAMESPACE', 'Cannot dispose during a transaction');
        // A failed preference flush remains retryable with the same ledger instances.
        if (this.ownsOrdinary || this.detachParent) this.ordinary.dispose();
        const failures: unknown[] = [];
        for (const child of this.children.values()) {
            try {
                child.dispose();
            } catch (error) {
                if (!child.disposed) throw error;
                failures.push(error);
            }
        }
        try {
            // 只有明确结束会话才允许把未确认日志交给下次打开处理。普通 dispose 仍报告未知提交。
            if (!this.closing || !this.journal.requiresReopen) this.finishCommit();
        } finally {
            this.disposed = true;
            this.children.clear();
            this.ledgers.clear();
            this.detachParent?.();
            this.detachParent = undefined;
            this.journal.release(this.disk);
            TransactionalPersistStore.namespaces.get(this.disk.storageIdentity ?? this.disk)?.delete(this.prefix);
        }
        if (failures.length) throw failures[0];
    }

    /** 读取物理槽位，依次查看当前事务、已提交日志和磁盘。缺键时返回 null。 */
    getItem(key: string): string | null {
        this.assertOpen();
        const stage = this.stage;
        if (!stage) return this.journal.getItem(this.disk, key);
        // computed 核对已提交版本时，归档槽位和信号中的账本索引必须来自同一快照。
        if (stage.writes.has(key) && isDraftVisible()) return stage.writes.get(key)!;
        if (stage.reads.has(key)) return stage.reads.get(key)!;
        const value = this.journal.getItem(this.disk, key);
        stage.reads.set(key, value);
        return value;
    }
    /** 底层双槽写入入口，仅接受本命名空间的槽位和有效的存档封装。普通业务值通过 set 写入。 */
    setItem(key: string, value: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(key, value);
        } else {
            forgeInvariant(this.journal.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            parseEnvelope(value, key);
            this.disk.setItem(key, value);
            this.journal.invalidateSlot(key);
        }
    }
    /** 删除本命名空间的物理槽位。在事务中会暂存删除操作，随事务提交生效。 */
    removeItem(key: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(key, null);
        } else {
            forgeInvariant(this.journal.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            this.disk.removeItem(key);
            this.journal.invalidateSlot(key);
        }
    }
}
