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
type Writes = Map<string, string | null>;
type TransactionStage = { writes: Writes; store: PersistStore; abort?: { error: unknown } };
/** One synchronous transaction across receipt ledgers and persistent keys within a namespace.
 * The checksummed commit record is durable before any target changes. Recovery is repeatable,
 * including after failure during replay. Uncommitted signal and receipt changes roll back before subscribers run.
 */
export class TransactionalPersistStore implements PersistStoreContract, StorageBackend {
    private readonly identity = Symbol('storage transaction');
    private readonly children = new Map<string, TransactionalPersistStore>();
    private disposed = false;
    private stage?: TransactionStage;
    private readonly ledgers = new Map<string, { version: number; ledger: unknown }>();
    private readonly changed = new Map<string, PersistKey<unknown>>();
    private readonly journal: NamespaceJournal;

    private static readonly namespaces = new WeakMap<object, Map<string, TransactionalPersistStore>>();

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
        readonly disk: StorageBackend,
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

    get pendingCount(): number {
        return (this.stage?.store ?? this.ordinary).pendingCount;
    }
    get<T>(key: PersistKey<T>): T {
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore)) {
            const result = this.read(key);
            forgeInvariant(result.status !== 'incompatible', 'FORGE_STORAGE_INCOMPATIBLE', key.id);
            return hasReadValue(result) ? result.value : key.defaultValue();
        }
        return (this.stage?.store ?? this.ordinary).get(key);
    }
    read<T>(key: PersistKey<T>) {
        if (!this.stage && this.journal.contains(this.prefix + key.id) && !(this.ordinary instanceof PersistStore))
            return readDualSlot(this, this.prefix, key);
        return (this.stage?.store ?? this.ordinary).read(key);
    }
    set<T>(key: PersistKey<T>, value: T): void {
        this.assertWritable();
        if (this.stage && !(this.ordinary instanceof PersistStore)) this.changed.set(key.id, key);
        this.store.set(key, value);
    }
    remove<T>(key: PersistKey<T>): void {
        this.assertWritable();
        if (this.stage && !(this.ordinary instanceof PersistStore)) this.changed.set(key.id, key);
        this.store.remove(key);
    }
    flush(includeDescendants = true) {
        this.assertWritable();
        return this.store.flush(includeDescendants);
    }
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

    getItem(key: string): string | null {
        if (this.stage?.writes.has(key)) return this.stage.writes.get(key)!;
        return this.journal.getItem(this.disk, key);
    }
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
