import type {
    CommitOrderInput,
    NotPromise,
    PersistKey,
    PrepareOrderInput,
    ReadonlySignal,
    ReceiptCommitOutcome,
    ReceiptDecision,
    ReceiptRecord,
    ReceiptStoreContract,
    StorageBackend,
} from '../contracts';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors';
import { computed, signal } from './signals';
import { computeChecksum, hasReadValue, readDualSlot, slotPaths, writeDualSlot } from './storage-envelope';

interface DurableReceiptLedger<TState> {
    readonly lastSeq: number;
    readonly state: TState;
    readonly receipts: readonly ReceiptRecord[];
}

export interface ReceiptStoreOptions<TState> {
    readonly ledgerId: string;
    readonly version?: number;
    readonly migrations?: PersistKey<unknown>['migrations'];
    readonly maxArchivedReceipts?: number;
    readonly initialState: () => TState;
    readonly validateState: (value: unknown) => value is TState;
    readonly nowMs?: () => number;
}

function isReceiptRecord(value: unknown): value is ReceiptRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const rec = value as Record<string, unknown>;
    return (
        typeof rec.orderId === 'string' &&
        rec.orderId.length > 0 &&
        typeof rec.seq === 'number' &&
        Number.isSafeInteger(rec.seq) &&
        rec.seq > 0 &&
        typeof rec.channel === 'string' &&
        typeof rec.productId === 'string' &&
        (rec.status === 'pending' || rec.status === 'committed' || rec.status === 'cancelled') &&
        typeof rec.createdAtMs === 'number' &&
        (rec.committedAtMs === undefined || typeof rec.committedAtMs === 'number') &&
        typeof rec.checksum === 'string'
    );
}

function receiptPayloadChecksum(channel: string, productId: string, payload: unknown): string {
    return computeChecksum(`${channel}|${productId}|${JSON.stringify(payload)}`);
}

export class ReceiptStore<TState> implements ReceiptStoreContract<TState> {
    private readonly key: PersistKey<DurableReceiptLedger<TState>>;
    private readonly ledgerSignal;
    private get ledger(): DurableReceiptLedger<TState> {
        return this.ledgerSignal.peek();
    }
    private set ledger(next: DurableReceiptLedger<TState>) {
        this.ledgerSignal.set(next);
    }
    private readonly stateSig;
    private readonly maxArchivedReceipts: number;
    private readonly readNow: () => number;

    constructor(
        private readonly prefix: string,
        private readonly backend: StorageBackend,
        private readonly options: ReceiptStoreOptions<TState>,
    ) {
        this.maxArchivedReceipts = options.maxArchivedReceipts ?? 256;
        this.readNow = options.nowMs ?? Date.now;
        this.key = {
            id: options.ledgerId,
            version: options.version ?? 1,
            migrations: options.migrations,
            defaultValue: () => ({
                lastSeq: 0,
                state: options.initialState(),
                receipts: [],
            }),
            validate: (raw: unknown): raw is DurableReceiptLedger<TState> => {
                if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
                const candidate = raw as Record<string, unknown>;
                return (
                    typeof candidate.lastSeq === 'number' &&
                    Number.isSafeInteger(candidate.lastSeq) &&
                    candidate.lastSeq >= 0 &&
                    options.validateState(candidate.state) &&
                    Array.isArray(candidate.receipts) &&
                    candidate.receipts.every(isReceiptRecord)
                );
            },
        };

        const loaded = readDualSlot(this.backend, this.prefix, this.key);
        forgeInvariant(
            loaded.status !== 'incompatible',
            'FORGE_STORAGE_INCOMPATIBLE',
            `Receipt ledger "${options.ledgerId}" requires a newer client`,
        );
        if (!hasReadValue(loaded)) {
            throw new ForgeError(
                'FORGE_STORAGE_CORRUPT',
                `Receipt ledger "${options.ledgerId}" is corrupted with no valid backup; refusing to reset economy state`,
            );
        }
        this.ledgerSignal = signal<DurableReceiptLedger<TState>>(loaded.value);
        this.stateSig = computed<TState>(() => this.ledgerSignal().state as NotPromise<TState>);
    }

    /** Another synchronous coordinator may have committed since this handle was opened. */
    private refreshBeforeWrite(): void {
        const durable = readDualSlot(this.backend, this.prefix, this.key);
        forgeInvariant(
            durable.status !== 'incompatible',
            'FORGE_STORAGE_INCOMPATIBLE',
            'The receipt ledger requires a newer client',
        );
        forgeInvariant(hasReadValue(durable), 'FORGE_STORAGE_CORRUPT', 'Cannot update an unreadable receipt ledger');
        if (durable.value.lastSeq > this.ledger.lastSeq) this.ledger = durable.value;
    }

    belongsTo(storage: StorageBackend): boolean {
        return this.backend === storage;
    }

    private archiveKeyFor(orderId: string): PersistKey<ReceiptRecord> {
        return {
            id: `receipt.${encodeURIComponent(this.options.ledgerId)}.${encodeURIComponent(orderId)}`,
            version: 1,
            defaultValue: () => {
                throw new ForgeError('FORGE_RECEIPT_ARCHIVE_MISSING', `Missing archived receipt "${orderId}"`);
            },
            validate: isReceiptRecord,
        };
    }

    private readArchivedReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined {
        const archiveKey = this.archiveKeyFor(orderId);
        const paths = slotPaths(this.prefix, archiveKey.id);
        if (this.backend.getItem(paths.primary) === null && this.backend.getItem(paths.backup) === null) {
            return undefined;
        }
        const res = readDualSlot(this.backend, this.prefix, archiveKey);
        if (res.status === 'loaded' || res.status === 'migrated' || res.status === 'recovered') {
            return res.value as ReceiptRecord<TPayload>;
        }
        throw new ForgeError('FORGE_STORAGE_CORRUPT', `Archived receipt "${orderId}" is corrupted`);
    }

    get state(): ReadonlySignal<TState> {
        return this.stateSig;
    }

    get lastSeq(): number {
        return this.ledger.lastSeq;
    }

    getState(): TState {
        return this.ledger.state;
    }

    getReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined {
        const found = this.ledger.receipts.find((r) => r.orderId === orderId);
        if (found !== undefined) {
            return found as ReceiptRecord<TPayload>;
        }
        return this.readArchivedReceipt<TPayload>(orderId);
    }

    listPending(): readonly ReceiptRecord[] {
        return Object.freeze(this.ledger.receipts.filter((r) => r.status === 'pending'));
    }

    prepareOrder<TPayload>(input: PrepareOrderInput<TPayload>): ReceiptRecord<TPayload> {
        this.refreshBeforeWrite();
        forgeInvariant(
            typeof input.orderId === 'string' && input.orderId.length > 0,
            'FORGE_RECEIPT_INVALID_ORDER',
            'orderId must be a non-empty string',
        );
        const checksum = receiptPayloadChecksum(input.channel, input.productId, input.payload);
        const existing = this.getReceipt<TPayload>(input.orderId);
        if (existing) {
            forgeInvariant(
                existing.checksum === checksum,
                'FORGE_RECEIPT_CONFLICT',
                `Order "${input.orderId}" already exists with conflicting payload`,
                { orderId: input.orderId },
            );
            return existing;
        }

        const nextSeq = this.ledger.lastSeq + 1;
        const record: ReceiptRecord<TPayload> = Object.freeze({
            orderId: input.orderId,
            seq: nextSeq,
            channel: input.channel,
            productId: input.productId,
            payload: input.payload,
            status: 'pending',
            createdAtMs: input.nowMs ?? this.readNow(),
            checksum,
        });

        const nextLedger: DurableReceiptLedger<TState> = {
            lastSeq: nextSeq,
            state: this.ledger.state,
            receipts: this.compactReceipts([...this.ledger.receipts, record]),
        };

        // Persist durably BEFORE mutating in-memory ledger so disk failure leaves clean state
        writeDualSlot(this.backend, this.prefix, this.key, nextLedger, nextSeq);
        this.ledger = nextLedger;
        return record;
    }

    commitOrder<TPayload>(input: CommitOrderInput<TState, TPayload>): ReceiptCommitOutcome<TState, TPayload> {
        this.refreshBeforeWrite();
        assertSyncFunction(input.applyState, 'ReceiptStore.commitOrder applyState');
        forgeInvariant(
            typeof input.orderId === 'string' && input.orderId.length > 0,
            'FORGE_RECEIPT_INVALID_ORDER',
            'orderId must be a non-empty string',
        );
        const checksum = receiptPayloadChecksum(input.channel, input.productId, input.payload);
        const existing = this.getReceipt<TPayload>(input.orderId);

        if (existing) {
            forgeInvariant(
                existing.checksum === checksum,
                'FORGE_RECEIPT_CONFLICT',
                `Order "${input.orderId}" conflicts with existing receipt payload`,
                { orderId: input.orderId },
            );
            forgeInvariant(
                existing.status !== 'cancelled',
                'FORGE_RECEIPT_CANCELLED',
                'Cannot commit a cancelled order',
            );
            if (existing.status === 'committed') {
                return Object.freeze({
                    status: 'duplicate',
                    seq: existing.seq,
                    state: this.ledger.state,
                    receipt: existing,
                });
            }
        }

        const now = input.nowMs ?? this.readNow();
        const nextSeq = this.ledger.lastSeq + 1;
        const committedReceipt: ReceiptRecord<TPayload> = Object.freeze({
            orderId: input.orderId,
            seq: nextSeq,
            channel: input.channel,
            productId: input.productId,
            payload: input.payload,
            status: 'committed',
            createdAtMs: existing?.createdAtMs ?? now,
            committedAtMs: now,
            checksum,
        });

        const nextState = assertSyncValue(
            input.applyState(this.ledger.state, committedReceipt),
            'ReceiptStore.commitOrder applyState',
        ) as TState;
        forgeInvariant(
            this.options.validateState(nextState),
            'FORGE_RECEIPT_STATE_INVALID',
            `Updated economy state failed validation for order "${input.orderId}"`,
        );

        const filtered = this.ledger.receipts.filter((r) => r.orderId !== input.orderId);
        const nextLedger: DurableReceiptLedger<TState> = {
            lastSeq: nextSeq,
            state: nextState,
            receipts: this.compactReceipts([...filtered, committedReceipt]),
        };

        // Single atomic dual-slot write of BOTH updated balance/inventory AND committed receipt!
        writeDualSlot(this.backend, this.prefix, this.key, nextLedger, nextSeq);
        this.ledger = nextLedger;

        return Object.freeze({
            status: 'committed',
            seq: nextSeq,
            state: nextState,
            receipt: committedReceipt,
        });
    }

    reconcilePending(
        resolver: (pending: ReceiptRecord, currentState: TState) => NotPromise<ReceiptDecision<TState>>,
        nowMs?: number,
    ): readonly ReceiptRecord[] {
        this.refreshBeforeWrite();
        assertSyncFunction(resolver, 'ReceiptStore.reconcilePending');
        const pendings = this.ledger.receipts.filter((r) => r.status === 'pending');
        if (pendings.length === 0) return Object.freeze([]);

        let workingState = this.ledger.state;
        let workingSeq = this.ledger.lastSeq;
        const workingReceipts = this.ledger.receipts.slice();
        const committedNow: ReceiptRecord[] = [];
        let changed = false;

        for (let i = 0; i < pendings.length; i++) {
            const pending = pendings[i];
            const decision = assertSyncValue(resolver(pending, workingState), 'ReceiptStore.reconcilePending');
            if (decision.action === 'keep') {
                continue;
            }
            changed = true;
            const idx = workingReceipts.findIndex((r) => r.orderId === pending.orderId);
            if (decision.action === 'discard') {
                workingSeq++;
                if (idx >= 0) workingReceipts.splice(idx, 1);
                continue;
            }
            if (decision.action === 'cancel') {
                workingReceipts[idx] = Object.freeze({ ...pending, seq: ++workingSeq, status: 'cancelled' });
                continue;
            }

            forgeInvariant(
                this.options.validateState(decision.nextState),
                'FORGE_RECEIPT_STATE_INVALID',
                `Reconciled state failed validation for pending order "${pending.orderId}"`,
            );
            workingSeq++;
            workingState = decision.nextState;
            const finalized: ReceiptRecord = Object.freeze({
                ...pending,
                seq: workingSeq,
                status: 'committed',
                committedAtMs: nowMs ?? this.readNow(),
            });
            if (idx >= 0) {
                workingReceipts[idx] = finalized;
            } else {
                workingReceipts.push(finalized);
            }
            committedNow.push(finalized);
        }

        if (changed) {
            const nextLedger: DurableReceiptLedger<TState> = {
                lastSeq: workingSeq,
                state: workingState,
                receipts: this.compactReceipts(workingReceipts),
            };
            writeDualSlot(this.backend, this.prefix, this.key, nextLedger, workingSeq);
            this.ledger = nextLedger;
        }

        return Object.freeze(committedNow);
    }

    private compactReceipts(list: readonly ReceiptRecord[]): readonly ReceiptRecord[] {
        if (list.length <= this.maxArchivedReceipts) {
            return Object.freeze(list.slice());
        }
        // Only archive a terminal state already present on disk. Bulk reconciliation
        // can produce several new terminal records before its ledger write succeeds.
        const pending = list.filter((r) => r.status === 'pending');
        const terminal = list.filter((r) => r.status !== 'pending');
        const splitIdx = terminal.length - Math.max(1, this.maxArchivedReceipts - pending.length);
        const retained = pending.slice();
        for (let i = 0; i < terminal.length; i++) {
            const rec = terminal[i];
            if (i >= splitIdx || rec.seq > this.ledger.lastSeq) {
                retained.push(rec);
                continue;
            }
            const archiveKey = this.archiveKeyFor(rec.orderId);
            const existing = this.readArchivedReceipt(rec.orderId);
            if (existing !== undefined) {
                forgeInvariant(
                    existing.checksum === rec.checksum && existing.status === rec.status,
                    'FORGE_RECEIPT_CONFLICT',
                    `Archived receipt "${rec.orderId}" checksum mismatch`,
                );
            } else {
                writeDualSlot(this.backend, this.prefix, archiveKey, rec, rec.seq);
            }
        }
        return Object.freeze(retained);
    }
}
