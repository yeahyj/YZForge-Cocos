import type {
    CommitOrderInput,
    NotPromise,
    PersistKey,
    PrepareOrderInput,
    ReadonlySignal,
    ReceiptCommitOutcome,
    ReceiptDecision,
    ReceiptDeliveryEvidence,
    ReceiptRecord,
    ReceiptStoreContract,
    StorageBackend,
} from '../contracts';
import type { TransactionalPersistStore } from './storage';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors.ts';
import { computed, signal, untracked } from './signals.ts';
import { ReceiptObservers } from './storage-observers.ts';
import { ReceiptArchive, type ArchiveIndex } from './storage-archive.ts';
import { computeChecksum, hasReadValue, readDualSlot, writeDualSlot } from './storage-envelope.ts';

/** 一次持久提交中的业务状态、收据序号与保留的订单记录。 */
interface DurableReceiptLedger<TState> {
    /** 该账本最新的变更序号。 */
    readonly lastSeq: number;
    /** 已经确认的业务状态。 */
    readonly state: TState;
    /** 按单号区间索引的完整归档段。 */
    readonly segments: ArchiveIndex;
    /** 仍随账本保留的订单，已归档订单按单号独立读取。 */
    readonly receipts: readonly ReceiptRecord[];
}

/** 描述一个持久账本的标识、状态结构、升级路径和时钟。 */
export interface ReceiptStoreOptions<TState> {
    /** 稳定账本标识。同一订单的核对证据须指向所属账本。 */
    readonly ledgerId: string;
    /** 当前存档版本，未指定时使用 1。 */
    readonly version?: number;
    /** 按版本登记账本存档的迁移函数。 */
    readonly migrations?: PersistKey<unknown>['migrations'];
    /** 创建全新账本时返回业务初始状态。 */
    readonly initialState: () => TState;
    /** 校验从磁盘恢复的业务状态结构。 */
    readonly validateState: (value: unknown) => value is TState;
    /** 用于订单记录的毫秒时钟，默认 Date.now。 */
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

function validOrders(records: unknown, lastSeq: number): boolean {
    if (!Array.isArray(records)) return false;
    if (records.length === 0) return true;
    const ids = new Set<string>();
    for (const row of records) {
        if (!isReceiptRecord(row) || row.status !== 'pending' || row.seq > lastSeq || ids.has(row.orderId))
            return false;
        ids.add(row.orderId);
    }
    return true;
}

/** 只在 JSON 状态进入账本时冻结，避免业务回调原地修改已提交快照，导致回滚后仍改变余额。 */
function snapshot<T>(value: T): T {
    if (value !== null && typeof value === 'object') {
        for (const child of Object.values(value)) snapshot(child);
        Object.freeze(value);
    }
    return value;
}

function receiptContents<T>({ orderId, channel, productId, payload }: PrepareOrderInput<T>): {
    identity: string;
    payload: T;
} {
    forgeInvariant(typeof orderId === 'string' && orderId.length > 0, 'FORGE_RECEIPT_INVALID_ORDER', 'Missing orderId');
    // Compare the durable JSON representation and detach the pending order from the caller's mutable payload.
    const contents = JSON.parse(JSON.stringify({ channel, productId, payload }), (_key, value: unknown) => {
        if (value === null || typeof value !== 'object') return value;
        if (Array.isArray(value)) return Object.freeze(value);
        const object = value as Record<string, unknown>;
        return Object.freeze(
            Object.fromEntries(
                Object.keys(object)
                    .sort()
                    .map((key) => [key, object[key]]),
            ),
        );
    });
    return { identity: JSON.stringify(contents), payload: contents.payload as T };
}

/** 通过 openLedger 取得的业务账本。按订单号将权益变化与收据一起持久化，可在重启后核对待确认订单。 */
export class ReceiptStore<TState> implements ReceiptStoreContract<TState> {
    private readonly archive: ReceiptArchive;
    private readonly key: PersistKey<DurableReceiptLedger<TState>>;
    private readonly ledgerSignal;
    private get ledger(): DurableReceiptLedger<TState> {
        return this.ledgerSignal.peek();
    }
    private set ledger(next: DurableReceiptLedger<TState>) {
        this.ledgerSignal.set(next);
    }
    private readonly observedOrders = new ReceiptObservers();
    private readonly stateSig;
    private readonly readNow: () => number;
    /** 由事务存储和账本配置创建，业务通常用 journal.openLedger 取得共享实例。 */
    constructor(
        /** 此账本所属的事务协调器；关联的写入应放在同一协调器上。 */
        readonly journal: TransactionalPersistStore,
        private readonly options: ReceiptStoreOptions<TState>,
        private readonly writer: StorageBackend,
    ) {
        this.archive = new ReceiptArchive(writer, journal.prefix, options.ledgerId);
        this.readNow = options.nowMs ?? Date.now;
        this.key = {
            id: options.ledgerId,
            version: options.version ?? 1,
            migrations: options.migrations,
            defaultValue: () => ({
                lastSeq: 0,
                state: options.initialState(),
                receipts: [],
                segments: [],
            }),
            validate: (raw: unknown): raw is DurableReceiptLedger<TState> => {
                if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
                const candidate = raw as Record<string, unknown>;
                return (
                    typeof candidate.lastSeq === 'number' &&
                    Number.isSafeInteger(candidate.lastSeq) &&
                    candidate.lastSeq >= 0 &&
                    options.validateState(candidate.state) &&
                    ReceiptArchive.validIndex(candidate.segments) &&
                    validOrders(candidate.receipts, candidate.lastSeq)
                );
            },
        };

        const loaded = readDualSlot(this.journal, this.journal.prefix, this.key, 'newest');
        forgeInvariant(
            loaded.status !== 'incompatible',
            'FORGE_STORAGE_INCOMPATIBLE',
            `Receipt ledger "${options.ledgerId}" requires a newer client`,
        );
        if (!hasReadValue(loaded) || loaded.seq !== loaded.value.lastSeq) {
            throw new ForgeError(
                'FORGE_STORAGE_CORRUPT',
                `Receipt ledger "${options.ledgerId}" is corrupted with no valid backup; refusing to reset economy state`,
            );
        }
        // 回退的挂单会绕过归档查询，还可被 reconcilePending 批量提交。两种状态并存时不能继续核销。
        for (const pending of loaded.value.receipts) {
            forgeInvariant(
                !this.archive.read(pending.orderId, loaded.value),
                'FORGE_STORAGE_CORRUPT',
                'Pending order already has a terminal receipt',
                { ledgerId: options.ledgerId, orderId: pending.orderId },
            );
        }
        this.ledgerSignal = signal<DurableReceiptLedger<TState>>(snapshot(loaded.value));
        this.stateSig = computed<TState>(() => this.ledgerSignal().state as NotPromise<TState>);
    }
    /** 当前账本标识，用于匹配核对证据。 */
    get ledgerId(): string {
        return this.options.ledgerId;
    }

    /** 可订阅的当前账户或库存状态。 */
    get state(): ReadonlySignal<TState> {
        return this.stateSig;
    }
    /** 当前存在活跃订阅的订单数。 */
    get observedOrderCount(): number {
        return this.observedOrders.size;
    }
    /** 已归档的完整段数，不读取磁盘。 */
    get archiveSegmentCount(): number {
        return ReceiptArchive.count(this.ledger.segments);
    }
    /** 最近一次账本写入的序号。 */
    get lastSeq(): number {
        return this.ledger.lastSeq;
    }
    /** 取得当前账户状态快照。 */
    getState(): TState {
        return this.ledger.state;
    }
    /** 按订单号查收据，未找到返回 undefined，归档无法确认时抛错。 */
    getReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined {
        const ledger = this.ledgerSignal();
        const found = ledger.receipts.find((r) => r.orderId === orderId);
        if (found !== undefined) {
            return found as ReceiptRecord<TPayload>;
        }
        return snapshot(this.archive.read(orderId, ledger)) as ReceiptRecord<TPayload> | undefined;
    }
    /** 在 computed 或 effect 中观察指定订单，仅此订单变化才需重新查询。 */
    observeReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined {
        this.observedOrders.track(orderId);
        return untracked(() => this.getReceipt<TPayload>(orderId));
    }

    private notifyOrder(orderId: string): void {
        this.observedOrders.notify(orderId);
    }
    /** 列出仍为 pending 的收据，用于启动或回前台时核对。 */
    listPending(): readonly ReceiptRecord[] {
        return Object.freeze(this.ledger.receipts.filter((r) => r.status === 'pending'));
    }
    /** 先持久保存待处理订单，再调用外部支付或发放流程。 */
    prepareOrder<TPayload>(input: PrepareOrderInput<TPayload>): ReceiptRecord<TPayload> {
        return this.journal.transaction(() => this.prepare(input));
    }

    private prepare<TPayload>(input: PrepareOrderInput<TPayload>): ReceiptRecord<TPayload> {
        const { identity, payload } = receiptContents(input);
        const existing = this.getReceipt<TPayload>(input.orderId);
        if (existing) {
            forgeInvariant(
                receiptContents(existing).identity === identity,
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
            payload,
            status: 'pending',
            createdAtMs: input.nowMs ?? this.readNow(),
            checksum: computeChecksum(identity),
        });
        const nextLedger: DurableReceiptLedger<TState> = {
            lastSeq: nextSeq,
            state: this.ledger.state,
            receipts: [...this.ledger.receipts, record],
            segments: this.ledger.segments,
        };
        // Persist durably BEFORE mutating in-memory ledger so disk failure leaves clean state
        writeDualSlot(this.writer, this.journal.prefix, this.key, nextLedger, nextSeq);
        this.ledger = nextLedger;
        this.notifyOrder(input.orderId);
        return record;
    }
    /** 同步提交新状态与收据。相同订单返回原收据，冲突载荷会抛错。 */
    commitOrder<TPayload>(input: CommitOrderInput<TState, TPayload>): ReceiptCommitOutcome<TState, TPayload> {
        return this.journal.transaction(() => this.commit(input));
    }
    /** 与 commitOrder 同样提交，收据无法确认时返回 pending-recovery，便于外围事务保存待核对数据。 */
    tryCommitOrder<TPayload>(input: CommitOrderInput<TState, TPayload>) {
        return this.journal.transaction(() => {
            let receipt: ReceiptRecord<TPayload> | undefined;
            try {
                receipt = this.getReceipt<TPayload>(input.orderId);
            } catch (error) {
                if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN')
                    return { status: 'pending-recovery' as const };
                throw error;
            }
            return this.commit(input, undefined, { receipt });
        });
    }
    /** 核对归档损坏或缺段的订单。传入同账本、同订单的独立到账证据，决定补记凭据还是发放权益。 */
    reconcileOrder<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
        evidence: ReceiptDeliveryEvidence,
    ): ReceiptCommitOutcome<TState, TPayload> {
        forgeInvariant(
            evidence.ledgerId === this.ledgerId &&
                evidence.orderId === input.orderId &&
                (evidence.delivery === 'already-granted' || evidence.delivery === 'not-granted'),
            'FORGE_RECEIPT_CONFLICT',
            'Delivery evidence must identify this ledger, order and delivery status',
        );
        return this.journal.transaction(() => this.commit(input, evidence.delivery));
    }
    /** 已由支付渠道核实到账身份和交易结果时，恢复原先取消的订单并按原单幂等提交。 */
    restoreCancelledOrder<TPayload>(input: CommitOrderInput<TState, TPayload>): ReceiptCommitOutcome<TState, TPayload> {
        return this.journal.transaction(() => this.commit(input, 'restore-cancelled'));
    }

    private commit<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
        recovery?: 'already-granted' | 'not-granted' | 'restore-cancelled',
        checked?: { receipt: ReceiptRecord<TPayload> | undefined },
    ): ReceiptCommitOutcome<TState, TPayload> {
        assertSyncFunction(input.applyState, 'ReceiptStore.commitOrder applyState');
        const { identity, payload } = receiptContents(input);
        let existing: ReceiptRecord<TPayload> | undefined;
        let uncertain = false;
        try {
            existing = checked ? checked.receipt : this.getReceipt<TPayload>(input.orderId);
        } catch (error) {
            if (
                (recovery !== 'already-granted' && recovery !== 'not-granted') ||
                !(error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN')
            )
                throw error;
            uncertain = true;
        }
        if (recovery) {
            forgeInvariant(
                uncertain ||
                    existing?.status === 'committed' ||
                    (recovery === 'restore-cancelled' && existing?.status === 'cancelled'),
                'FORGE_RECEIPT_CONFLICT',
                'Order does not qualify for this recovery',
            );
        }

        if (existing) {
            forgeInvariant(
                receiptContents(existing).identity === identity,
                'FORGE_RECEIPT_CONFLICT',
                `Order "${input.orderId}" conflicts with existing receipt payload`,
                { orderId: input.orderId },
            );
            forgeInvariant(
                existing.status !== 'cancelled' || recovery === 'restore-cancelled',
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
            payload,
            status: 'committed',
            createdAtMs: existing?.createdAtMs ?? now,
            committedAtMs: now,
            checksum: computeChecksum(identity),
        });

        const before = this.ledger;
        const nextState =
            recovery === 'already-granted'
                ? this.ledger.state
                : (assertSyncValue(
                      input.applyState(this.ledger.state, committedReceipt),
                      'ReceiptStore.commitOrder applyState',
                  ) as TState);
        forgeInvariant(this.ledger === before, 'FORGE_RECEIPT_REENTRANT', 'applyState changed its own ledger');
        forgeInvariant(
            this.options.validateState(nextState),
            'FORGE_RECEIPT_STATE_INVALID',
            `Updated economy state failed validation for order "${input.orderId}"`,
        );

        const segments = this.archive.write(committedReceipt, before.segments, recovery !== undefined);
        const filtered = this.ledger.receipts.filter((r) => r.orderId !== input.orderId);
        const nextLedger: DurableReceiptLedger<TState> = {
            lastSeq: nextSeq,
            state: snapshot(nextState),
            receipts: filtered,
            segments,
        };

        writeDualSlot(this.writer, this.journal.prefix, this.key, nextLedger, nextSeq);
        this.ledger = nextLedger;
        this.notifyOrder(input.orderId);
        return Object.freeze({
            status: 'committed',
            seq: nextSeq,
            state: nextState,
            receipt: committedReceipt,
        });
    }
    /** 逐笔同步处理待查单，返回本次核对后新提交的收据。 */
    reconcilePending(
        resolver: (pending: ReceiptRecord, currentState: TState) => NotPromise<ReceiptDecision<TState>>,
        nowMs?: number,
    ): readonly ReceiptRecord[] {
        return this.journal.transaction(() => this.reconcile(resolver, nowMs));
    }

    private reconcile(
        resolver: (pending: ReceiptRecord, currentState: TState) => NotPromise<ReceiptDecision<TState>>,
        nowMs?: number,
    ): readonly ReceiptRecord[] {
        assertSyncFunction(resolver, 'ReceiptStore.reconcilePending');
        const before = this.ledger;
        let workingState = before.state;
        let workingSeq = before.lastSeq;
        const remaining: ReceiptRecord[] = [];
        const finalized: ReceiptRecord[] = [];
        for (const pending of before.receipts) {
            if (pending.status !== 'pending') {
                remaining.push(pending);
                continue;
            }
            const decision = assertSyncValue(resolver(pending, workingState), 'ReceiptStore.reconcilePending');
            forgeInvariant(this.ledger === before, 'FORGE_RECEIPT_REENTRANT', 'Resolver changed its own ledger');
            if (decision.action === 'keep') {
                remaining.push(pending);
                continue;
            }
            workingSeq++;
            this.notifyOrder(pending.orderId);
            if (decision.action === 'discard') continue;

            if (decision.action === 'cancel') {
                finalized.push(Object.freeze({ ...pending, seq: workingSeq, status: 'cancelled' }));
            } else {
                forgeInvariant(
                    this.options.validateState(decision.nextState),
                    'FORGE_RECEIPT_STATE_INVALID',
                    `Reconciled state failed validation for pending order "${pending.orderId}"`,
                );
                workingState = snapshot(decision.nextState);
                finalized.push(
                    Object.freeze({
                        ...pending,
                        seq: workingSeq,
                        status: 'committed',
                        committedAtMs: nowMs ?? this.readNow(),
                    }),
                );
            }
        }

        if (workingSeq !== before.lastSeq) {
            // 所有 resolver 都按原账本读取收据。最后再封段，避免后续回调查到已移除的单据。
            let segments = before.segments;
            let committed = 0;
            for (const record of finalized) {
                segments = this.archive.write(record, segments);
                if (record.status === 'committed') finalized[committed++] = record;
            }
            finalized.length = committed;
            const nextLedger: DurableReceiptLedger<TState> = {
                lastSeq: workingSeq,
                state: workingState,
                receipts: remaining,
                segments,
            };
            writeDualSlot(this.writer, this.journal.prefix, this.key, nextLedger, workingSeq);
            this.ledger = nextLedger;
        }

        return Object.freeze(finalized);
    }
}
