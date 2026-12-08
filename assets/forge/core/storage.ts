import type {
    CommitOrderInput,
    PersistKey,
    PersistStoreContract,
    ReceiptCommitOutcome,
    StorageBackend,
} from '../contracts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from './errors';
import { assertSessionStorageBackend } from './web-storage-writer';
import { batch } from './signals';
import { collectSignalWrites } from './signal-draft';
import { NamespaceJournal } from './storage-journal';
import { hasReadValue, readDualSlot, slotPaths } from './storage-envelope';
import { PersistStore } from './storage-preferences';
import { ReceiptStore, type ReceiptStoreOptions } from './storage-receipts';

export {
    readDualSlot,
    writeDualSlot,
    computeChecksum,
    createMiniGameStorageBackend,
    type MiniGameStorageApi,
} from './storage-envelope';
export { PersistStore, ImmediatePersistStore, type PersistStoreOptions } from './storage-preferences';
export type { ReceiptStore, ReceiptStoreOptions } from './storage-receipts';

let transactionOwner: symbol | undefined;
/** 本次事务将要写入的物理键值集合，null 表示删除。 */
type Writes = Map<string, string | null>;
/** 一个同步事务尚未发布的键值改动、暂存读写视图和失败原因。 */
type TransactionStage = {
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
    private disposed = false;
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

    private stageWrite(writes: Writes, key: string, value: string | null): void {
        forgeInvariant(this.journal.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
        if (value !== null) this.journal.validateSlot(value);
        writes.set(key, value);
    }

    private finishCommit(): void {
        this.journal.replay(this.disk);
        if (!this.stage) {
            for (const key of this.changed.values()) this.ordinary.read(key);
            this.changed.clear();
        }
    }

    /** 在同一同步事务中执行一组修改，失败时撤销本次暂存的写入。 */
    transaction<T>(apply: () => T): T {
        assertSyncFunction(apply, 'TransactionalPersistStore.transaction');
        if (this.stage) {
            try {
                return assertSyncValue(apply(), 'TransactionalPersistStore.transaction');
            } catch (error) {
                this.stage.abort = { error };
                throw error;
            }
        }
        this.assertWritable();
        this.finishCommit();
        // The WAL owns only this namespace. Descendant writes keep their own frame boundary.
        const previous = this.ordinary.flush(false);
        if (previous.failures.length) throw previous.failures[0].error;
        let result!: T;
        const writes: Writes = new Map();
        const store = new PersistStore(this.prefix, this, { scheduleEndOfFrame: () => {} });
        const stage: TransactionStage = { writes, store };
        this.stage = stage;
        transactionOwner = this.identity;
        let publish: () => void;
        try {
            publish = collectSignalWrites(() => {
                result = assertSyncValue(apply(), 'TransactionalPersistStore.transaction');
                if (stage.abort) throw stage.abort.error;
                const report = store.flush();
                if (report.failures.length) throw report.failures[0].error;
                if (writes.size) {
                    // Both replicas must describe this commit. An older balance paired with a newer receipt loses a grant.
                    for (const [slot, value] of writes) {
                        const id = slot.slice(this.prefix.length);
                        if (!id.startsWith('@')) writes.set(slotPaths(this.prefix, id).backup, value);
                    }
                    this.journal.commit(this.disk, writes);
                }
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
        const ledger = new ReceiptStore(this, options);
        this.ledgers.set(options.ledgerId, { version, ledger });
        return ledger;
    }

    /**
     * 把账本状态、收据和可选的关联写入放在一个事务中提交，返回首次提交或重复订单的结果。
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
    commitReceipt<T, P>(
        ledger: ReceiptStore<T>,
        input: CommitOrderInput<T, P>,
        apply?: (state: T) => void,
    ): ReceiptCommitOutcome<T, P> {
        forgeInvariant(
            ledger.journal === this,
            'FORGE_STORAGE_TRANSACTION_NAMESPACE',
            'Receipt belongs to another store',
        );
        return this.transaction(() => {
            const outcome = ledger.commitOrder(input);
            if (outcome.status === 'committed' && apply)
                assertSyncValue(apply(outcome.state), 'TransactionalPersistStore.commitReceipt');
            return outcome;
        });
    }

    private get store(): PersistStoreContract {
        this.finishCommit();
        return this.stage?.store ?? this.ordinary;
    }

    private assertWritable(): void {
        forgeInvariant(!this.disposed, 'FORGE_STORAGE_DISPOSED', 'Storage namespace has been released');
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
    /** 便捷取值，普通键损坏时回退默认值，版本过新时抛错。 */
    get<T>(key: PersistKey<T>): T {
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore)) {
            const result = this.read(key);
            forgeInvariant(result.status !== 'incompatible', 'FORGE_STORAGE_INCOMPATIBLE', key.id);
            return hasReadValue(result) ? result.value : key.defaultValue();
        }
        return (this.stage?.store ?? this.ordinary).get(key);
    }
    /** 读取值与恢复状态，业务可区分缺失、损坏及版本过新。 */
    read<T>(key: PersistKey<T>) {
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore))
            return readDualSlot(this, this.prefix, key);
        return (this.stage?.store ?? this.ordinary).read(key);
    }
    /** 事务中暂存本键，提交成功后一起发布。事务外按该协调器所用普通存储的策略写入。 */
    set<T>(key: PersistKey<T>, value: T): void {
        this.assertWritable();
        if (this.stage && !(this.ordinary instanceof PersistStore)) this.changed.set(key.id, key);
        this.store.set(key, value);
    }
    /** 移除该键的主槽、备份与本地待写值。 */
    remove<T>(key: PersistKey<T>): void {
        this.assertWritable();
        if (this.stage && !(this.ordinary instanceof PersistStore)) this.changed.set(key.id, key);
        this.store.remove(key);
    }
    /** 同步刷盘并返回逐键报告，传 false 只处理当前命名空间。 */
    flush(includeDescendants = true) {
        this.assertWritable();
        return this.store.flush(includeDescendants);
    }
    /** 在开始事务前取得子命名空间的协调器，同一次事务只能写入一个命名空间。 */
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
        return child;
    }
    /** 释放协调器管理的存档与子命名空间。 */
    dispose(): void {
        if (this.disposed) return;
        this.assertWritable();
        forgeInvariant(!this.stage, 'FORGE_STORAGE_TRANSACTION_NAMESPACE', 'Cannot dispose during a transaction');
        // A failed preference flush remains retryable with the same ledger instances.
        if (this.ownsOrdinary) this.ordinary.dispose();
        const failures: unknown[] = [];
        for (const child of this.children.values()) {
            try {
                child.dispose();
            } catch (error) {
                failures.push(error);
            }
        }
        try {
            this.finishCommit();
        } finally {
            this.disposed = true;
            this.children.clear();
            this.ledgers.clear();
            TransactionalPersistStore.namespaces.get(this.disk.storageIdentity ?? this.disk)?.delete(this.prefix);
        }
        if (failures.length) throw failures[0];
    }

    /** 读取物理槽位，依次查看当前事务、已提交日志和磁盘。缺键时返回 null。 */
    getItem(key: string): string | null {
        if (this.stage?.writes.has(key)) return this.stage.writes.get(key)!;
        return this.journal.getItem(this.disk, key);
    }
    /** 底层双槽写入入口，仅接受本命名空间的槽位和有效的存档封装。普通业务值通过 set 写入。 */
    setItem(key: string, value: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(this.stage.writes, key, value);
        } else {
            forgeInvariant(this.journal.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            this.journal.validateSlot(value);
            this.disk.setItem(key, value);
            this.journal.invalidateSlot(key);
        }
    }
    /** 删除本命名空间的物理槽位。在事务中会暂存删除操作，随事务提交生效。 */
    removeItem(key: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(this.stage.writes, key, null);
        } else {
            forgeInvariant(this.journal.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            this.disk.removeItem(key);
            this.journal.invalidateSlot(key);
        }
    }
}
