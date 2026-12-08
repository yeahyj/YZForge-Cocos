import type {
    CommitOrderInput,
    PersistKey,
    PersistStoreContract,
    ReceiptCommitOutcome,
    StorageBackend,
} from '../contracts';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors';
import { batch } from './signals';
import { collectSignalWrites } from './signal-draft';
import { computeChecksum, decodeEnvelope, encodeEnvelope, slotPaths, type EnvelopeV1 } from './storage-envelope';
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
type WalEntries = readonly (readonly [string, string | null])[];

function validateSlotEnvelope(raw: string): void {
    const envelope: Partial<EnvelopeV1> | null = JSON.parse(raw);
    forgeInvariant(
        envelope?.format === 'forge-save-v1' &&
            Number.isSafeInteger(envelope.version) &&
            envelope.version! > 0 &&
            Number.isSafeInteger(envelope.seq) &&
            envelope.seq! >= 0 &&
            typeof envelope.payload === 'string' &&
            envelope.checksum === computeChecksum(`${envelope.version}:${envelope.seq}:${envelope.payload}`),
        'FORGE_STORAGE_CORRUPT',
        'Invalid dual-slot transaction target',
    );
}

/** One synchronous transaction across receipt ledgers and persistent keys within a namespace.
 * The checksummed commit record is durable before any target changes. Recovery is repeatable,
 * including after failure during replay. Uncommitted signal and receipt changes roll back before subscribers run.
 */
export class TransactionalPersistStore implements PersistStoreContract, StorageBackend {
    private readonly identity = Symbol('storage transaction');
    private readonly children = new Map<string, TransactionalPersistStore>();
    private disposed = false;
    private stage?: TransactionStage;
    private pending?: Writes;
    private readonly ledgers = new Map<string, { version: number; ledger: unknown }>();
    private readonly changed = new Map<string, PersistKey<unknown>>();
    private readonly journal: PersistKey<WalEntries>;

    private static readonly namespaces = new WeakMap<object, Map<string, TransactionalPersistStore>>();

    static open(disk: StorageBackend, prefix: string, ordinary?: PersistStoreContract): TransactionalPersistStore {
        const identity = disk.storageIdentity ?? disk;
        let namespaces = this.namespaces.get(identity);
        if (!namespaces) this.namespaces.set(identity, (namespaces = new Map()));
        const existing = namespaces.get(prefix);
        if (existing && !existing.disposed) return existing;
        const coordinator = new TransactionalPersistStore(disk, prefix, ordinary);
        namespaces.set(prefix, coordinator);
        return coordinator;
    }

    private constructor(
        readonly disk: StorageBackend,
        readonly prefix: string,
        private readonly ordinary: PersistStoreContract = new PersistStore(prefix, disk),
    ) {
        this.journal = {
            id: 'transaction',
            version: 1,
            defaultValue: () => [],
            validate: (entries: unknown): entries is WalEntries =>
                Array.isArray(entries) &&
                entries.every(
                    (entry) =>
                        Array.isArray(entry) &&
                        entry.length === 2 &&
                        typeof entry[0] === 'string' &&
                        this.ownsSlot(entry[0]) &&
                        (entry[1] === null || typeof entry[1] === 'string'),
                ),
        };
        const saved = this.disk.getItem(this.journalKey);
        if (saved === null) return;
        try {
            const { value } = decodeEnvelope(this.journal, saved);
            for (const [, raw] of value) if (raw !== null) validateSlotEnvelope(raw);
            this.pending = new Map(value);
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') throw error;
            // An incomplete journal was never committed. No target was written before the commit point.
            this.disk.removeItem(this.journalKey);
            return;
        }
        this.finishCommit();
    }

    private get journalKey(): string {
        return this.prefix + '@wal';
    }

    private ownsSlot(key: string): boolean {
        if (!key.startsWith(this.prefix)) return false;
        const path = key.slice(this.prefix.length);
        const id = path.startsWith('@backup/') ? decodeURIComponent(path.slice(8)) : path;
        return id.length > 0 && !id.startsWith('@');
    }

    private writeJournal(value: string): void {
        try {
            this.disk.setItem(this.journalKey, value);
        } catch (cause) {
            throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', 'Failed to write transaction journal', { cause });
        }
    }

    private stageWrite(writes: Writes, key: string, value: string | null): void {
        forgeInvariant(this.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
        if (value !== null) validateSlotEnvelope(value);
        writes.set(key, value);
    }

    private finishCommit(): void {
        if (!this.pending) return;
        this.assertWritable();
        for (const [key, value] of this.pending) {
            if (value === null) this.disk.removeItem(key);
            else {
                forgeInvariant(this.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
                validateSlotEnvelope(value);
                this.disk.setItem(key, value);
            }
        }
        for (const key of this.changed.values()) this.ordinary.read(key);
        this.disk.removeItem(this.journalKey);
        this.pending = undefined;
        this.changed.clear();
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
                    this.writeJournal(encodeEnvelope(this.journal, Array.from(writes), 1));
                    this.pending = writes;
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
        return this.store.pendingCount;
    }
    get<T>(key: PersistKey<T>): T {
        return this.store.get(key);
    }
    read<T>(key: PersistKey<T>) {
        return this.store.read(key);
    }
    set<T>(key: PersistKey<T>, value: T): void {
        this.assertWritable();
        if (this.stage) {
            this.changed.set(key.id, key);
        }
        this.store.set(key, value);
    }
    remove<T>(key: PersistKey<T>): void {
        this.assertWritable();
        if (this.stage) {
            this.changed.set(key.id, key);
        }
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
        for (const child of this.children.values()) child.dispose();
        this.children.clear();
        this.ledgers.clear();
        this.store.dispose();
        this.disposed = true;
        TransactionalPersistStore.namespaces.get(this.disk.storageIdentity ?? this.disk)?.delete(this.prefix);
    }

    getItem(key: string): string | null {
        if (this.stage?.writes.has(key)) return this.stage.writes.get(key)!;
        if (this.pending?.has(key)) return this.pending.get(key)!;
        return this.disk.getItem(key);
    }
    setItem(key: string, value: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(this.stage.writes, key, value);
        } else {
            forgeInvariant(this.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            validateSlotEnvelope(value);
            this.disk.setItem(key, value);
        }
    }
    removeItem(key: string): void {
        this.assertWritable();
        this.finishCommit();
        if (this.stage) {
            this.stageWrite(this.stage.writes, key, null);
        } else {
            forgeInvariant(this.ownsSlot(key), 'FORGE_STORAGE_KEY_INVALID', key);
            this.disk.removeItem(key);
        }
    }
}
