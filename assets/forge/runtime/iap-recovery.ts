import type { NotPromise, PersistKey, PrivacyGateContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
import type { ReceiptStore } from '../core/storage-receipts';

/** 平台仍等待处理的一笔交易，用订单号、商品号及渠道票据进行恢复。 */
export interface PlatformIapTransaction {
    /** 这笔交易对应的原订单号。 */
    readonly orderId: string;
    /** 渠道识别的商品编号。 */
    readonly productId: string;
    /** 交给服务端验单并用于渠道确认的票据。 */
    readonly channelToken: string;
}

function isTransaction(value: unknown): value is PlatformIapTransaction {
    if (!value || typeof value !== 'object') return false;
    const tx = value as Partial<PlatformIapTransaction>;
    return (
        typeof tx.orderId === 'string' &&
        tx.orderId.length > 0 &&
        typeof tx.productId === 'string' &&
        tx.productId.length > 0 &&
        typeof tx.channelToken === 'string' &&
        tx.channelToken.length > 0
    );
}

/** 在本地保存以待渠道确认的票据，包含服务端核实标记。 */
interface WalletTicket extends PlatformIapTransaction {
    /** 票据与受益人是否经过当前流程核实。 */
    readonly verified: boolean;
}

// 平台回调可能晚于另一轮补单。仅在原付款尚未返回时，按账本和订单记住已确认的票据。
const cashierConfirmations = new WeakMap<object, Map<string, Set<string>>>();

/** 单次调起收银台的结果。paid 携带票据进入验单，cancelled 表示退出，pending-external 表示仍要查询渠道。 */
export type CashierInvokeResult =
    | { readonly status: 'paid'; readonly channelToken: string }
    | { readonly status: 'cancelled' }
    | { readonly status: 'pending-external' };

/** 服务端验单结果。有效和取消结论都须带已核实的 recipientId。信息不足时返回 retry-later 以保留原单。 */
export type ServerVerifyDecision =
    | { readonly status: 'valid' | 'invalid-or-cancelled'; readonly recipientId: string }
    | { readonly status: 'retry-later'; readonly reason?: string };

/** 已获准占用收银台时可调用的付款函数，传入订单号和商品号。 */
type RequestPayment = (orderId: string, productId: string) => Promise<CashierInvokeResult>;

/** 为支付恢复提供收银台、未完成交易查询以及渠道确认接口。 */
export interface IapPlatformDriver {
    /** 先取得收银台使用权再执行 use，由 use 登记订单并通过传入的 pay 调起支付。 */
    presentCashier(use: (pay: RequestPayment) => Promise<CashierInvokeResult>): Promise<CashierInvokeResult>;
    /** 查询渠道仍未确认完成的交易，供启动或重试时逐单核对。 */
    queryUnfinishedTransactions(): Promise<readonly PlatformIapTransaction[]>;
    /** 通知渠道该订单已经处理，传入原订单号和对应票据。 */
    finishTransaction(orderId: string, channelToken: string): Promise<void>;
}

/** 为支付流程指定收款账本、渠道操作和服务端验单方式。 */
export interface IapRecoveryMachineOptions<TState, TPayload> {
    /** 接收权益、保存收据的账本。 */
    readonly store: ReceiptStore<TState>;
    /** 服务端认定的收款钱包身份，必须与该账本绑定的身份相同。 */
    readonly recipientId: string;
    /** 稳定的支付渠道标识，恢复时按渠道匹配。 */
    readonly channel: string;
    /** 提供打开收银台、查单及确认的适配器。 */
    readonly driver: IapPlatformDriver;
    /** 收到恢复失败的订单标识和原因，便于后续定位。 */
    readonly onRecoveryError?: (orderId: string, error: unknown) => void;
    /** 向服务端核实订单和受益人。临时故障可返回 retry-later。 */
    readonly verifyWithServer: (
        orderId: string,
        productId: string,
        channelToken?: string,
    ) => Promise<ServerVerifyDecision>;
    /** 根据原状态、订单载荷及商品号同步计算新状态，由框架与收据一起提交。 */
    readonly applyGrant: (currentState: TState, payload: TPayload, productId: string) => NotPromise<TState>;
    /** 恢复到只有渠道记录的订单时，按商品号与订单号重建业务载荷。 */
    readonly buildFallbackPayload: (productId: string, orderId: string) => TPayload;
    /** 在执行受保护的支付、验单及确认前检查授权。 */
    readonly privacy?: PrivacyGateContract;
    /** 记录订单时间的毫秒时钟。 */
    readonly nowMs?: () => number;
}

/** 一笔购买当前可确认的结果与账本快照。 */
export interface IapPurchaseResult<TState> {
    /** committed 表示首次入账，duplicate 表示已入账，busy 可用原号重试，pending-recovery 等待核对，cancelled 表示取消。 */
    readonly status: 'committed' | 'duplicate' | 'cancelled' | 'busy' | 'pending-recovery';
    /** 此次结果对应的原订单号。 */
    readonly orderId: string;
    /** 返回时该账本的当前业务状态。 */
    readonly state: TState;
}

/** 负责购买和补单。把服务端验单、受益人核对、权益提交及渠道确认串联为可恢复流程。 */
export class IapRecoveryMachine<TState, TPayload = unknown> {
    private readonly inFlightByOrder = new Map<string, Promise<IapPurchaseResult<TState>>>();
    private readonly tickets: PersistKey<readonly WalletTicket[]>;
    private recoveringPromise: Promise<number> | null = null;

    /** 以某个账本、收款人及渠道建立恢复流程。 */
    constructor(
        private readonly opts: IapRecoveryMachineOptions<TState, TPayload>,
        private readonly session?: { readonly closed: boolean; track(task: Promise<unknown>): void },
    ) {
        this.assertOpen();
        const { store, channel, recipientId } = opts;
        forgeInvariant(
            recipientId.length > 0 && channel.length > 0,
            'FORGE_IAP_IDENTITY',
            'Payment requires a recipient and channel',
        );
        const ledger = encodeURIComponent(store.ledgerId);
        const owner: PersistKey<string> = {
            id: 'iap.recipient/' + ledger,
            version: 1,
            defaultValue: () => '',
            validate: (v): v is string => typeof v === 'string',
        };
        store.journal.transaction(() => {
            const binding = store.journal.read(owner);
            forgeInvariant('value' in binding, 'FORGE_IAP_IDENTITY', 'Cannot read the receipt ledger recipient');
            const bound = binding.value;
            forgeInvariant(
                !bound || bound === recipientId,
                'FORGE_IAP_IDENTITY',
                'Receipt ledger belongs to another recipient',
            );
            if (!bound) store.journal.set(owner, recipientId);
        });
        this.tickets = {
            id: 'iap.tokens/' + encodeURIComponent(channel) + '/' + ledger + '/' + encodeURIComponent(recipientId),
            version: 1,
            defaultValue: () => [],
            validate: (value): value is readonly WalletTicket[] =>
                Array.isArray(value) &&
                value.every((tx) => isTransaction(tx) && 'verified' in tx && typeof tx.verified === 'boolean'),
        };
    }

    private assertOpen(): void {
        forgeInvariant(!this.session?.closed, 'FORGE_SCOPE_DISPOSED', 'Payment session has closed');
    }

    private saveTicket(tx: PlatformIapTransaction, verified: boolean): void {
        const journal = this.opts.store.journal;
        journal.transaction(() => {
            const saved = journal.get(this.tickets);
            const same = (item: WalletTicket) => item.orderId === tx.orderId && item.channelToken === tx.channelToken;
            const existing = saved.find(same);
            if (existing && (existing.verified || !verified)) return;
            journal.set(this.tickets, [...saved.filter((item) => !same(item)), { ...tx, verified }]);
        });
    }

    private result(orderId: string, status: IapPurchaseResult<TState>['status']): IapPurchaseResult<TState> {
        return { orderId, status, state: this.opts.store.getState() };
    }

    private checkProduct(orderId: string, productId: string) {
        const receipt = this.opts.store.getReceipt<TPayload>(orderId);
        forgeInvariant(
            !receipt || (receipt.productId === productId && receipt.channel === this.opts.channel),
            'FORGE_RECEIPT_CONFLICT',
            'Order product or channel changed: ' + orderId,
        );
        return receipt;
    }

    /** 使用稳定订单号发起或重试购买。只在 committed 时展示本次新增权益，待核对时保留原单。 */
    async purchase(orderId: string, productId: string, payload: TPayload): Promise<IapPurchaseResult<TState>> {
        this.assertOpen();
        this.opts.privacy?.assertConsented('iap.purchase');
        const active = this.inFlightByOrder.get(orderId);
        if (active) {
            const result = await active;
            try {
                this.checkProduct(orderId, productId);
            } catch (error) {
                if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN')
                    return this.result(orderId, 'pending-recovery');
                throw error;
            }
            return result.status === 'committed' ? this.result(orderId, 'duplicate') : result;
        }
        const task = this.runOrder(orderId, () => this.executePurchase(orderId, productId, payload));
        this.session?.track(task);
        return task;
    }

    private runOrder(orderId: string, work: () => Promise<IapPurchaseResult<TState>>) {
        const task = Promise.resolve()
            .then(() => (this.session?.closed ? this.result(orderId, 'pending-recovery') : work()))
            .catch((error: unknown) => {
                if (!(error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN')) throw error;
                this.opts.onRecoveryError?.(orderId, error);
                return this.result(orderId, 'pending-recovery');
            })
            .finally(() => this.inFlightByOrder.delete(orderId));
        this.inFlightByOrder.set(orderId, task);
        return task;
    }

    private async executePurchase(orderId: string, productId: string, payload: TPayload) {
        const { store, driver, channel, privacy } = this.opts;
        privacy?.assertConsented('iap.purchase');
        if (this.checkProduct(orderId, productId)) {
            const platform = await driver.queryUnfinishedTransactions().catch(() => []);
            if (this.session?.closed) return this.result(orderId, 'pending-recovery');
            const tx = this.pendingTickets(platform).get(orderId)?.values().next().value;
            if (tx) this.checkProduct(orderId, tx.productId);
            return this.settle(orderId, productId, tx?.channelToken);
        }
        let invoked = false;
        let savedToken: string | undefined;
        let cashier: CashierInvokeResult;
        try {
            cashier = await driver.presentCashier(async (pay) => {
                privacy?.assertConsented('iap.purchase');
                if (this.checkProduct(orderId, productId)) return { status: 'pending-external' };
                store.prepareOrder({ orderId, productId, channel, payload, nowMs: this.opts.nowMs?.() });
                invoked = true;
                let waiting = cashierConfirmations.get(store);
                if (!waiting) {
                    waiting = new Map();
                    cashierConfirmations.set(store, waiting);
                }
                const confirmed = new Set<string>();
                waiting.set(orderId, confirmed);
                try {
                    const result = await pay(orderId, productId);
                    if (
                        result.status === 'paid' &&
                        typeof result.channelToken === 'string' &&
                        result.channelToken &&
                        !confirmed.has(result.channelToken)
                    ) {
                        this.saveTicket({ orderId, productId, channelToken: result.channelToken }, false);
                        savedToken = result.channelToken;
                    }
                    return result;
                } finally {
                    waiting.delete(orderId);
                }
            });
        } catch (error) {
            if (invoked) return this.result(orderId, 'pending-recovery');
            if (error instanceof ForgeError && error.code === 'SDK_BUSY') return this.result(orderId, 'busy');
            throw error;
        }
        if (cashier.status === 'cancelled') return this.result(orderId, 'cancelled');
        if (
            cashier.status !== 'paid' ||
            !savedToken ||
            cashier.channelToken !== savedToken ||
            privacy?.consented === false
        )
            return this.result(orderId, 'pending-recovery');
        return this.settle(orderId, productId, savedToken);
    }

    private pendingTickets(platform: readonly PlatformIapTransaction[]) {
        // 同单不同票据都要核实并确认。优先清理已经验单但确认失败的票据。
        const byId = new Map<string, Map<string, PlatformIapTransaction>>();
        const add = (tx: PlatformIapTransaction) => {
            let tickets = byId.get(tx.orderId);
            if (!tickets) {
                tickets = new Map();
                byId.set(tx.orderId, tickets);
            }
            if (!tickets.has(tx.channelToken)) tickets.set(tx.channelToken, tx);
        };
        const saved = this.opts.store.journal.get(this.tickets);
        for (const tx of saved) if (tx.verified) add(tx);
        for (const tx of platform) if (isTransaction(tx)) add(tx);
        for (const tx of saved) if (!tx.verified) add(tx);
        return byId;
    }

    private async finish(orderId: string, status: IapPurchaseResult<TState>['status'], token?: string) {
        if (token) {
            if (this.session?.closed) return this.result(orderId, 'pending-recovery');
            this.opts.privacy?.assertConsented('iap.finishTransaction');
            const { journal } = this.opts.store;
            try {
                await this.opts.driver.finishTransaction(orderId, token);
                cashierConfirmations.get(this.opts.store)?.get(orderId)?.add(token);
                journal.transaction(() => {
                    const saved = journal.get(this.tickets);
                    const kept = saved.filter((item) => item.orderId !== orderId || item.channelToken !== token);
                    if (saved.length !== kept.length) journal.set(this.tickets, kept);
                });
            } catch {
                return this.result(orderId, 'pending-recovery');
            }
        }
        return this.result(orderId, status);
    }

    private async settle(orderId: string, productId: string, channelToken?: string) {
        if (this.session?.closed) return this.result(orderId, 'pending-recovery');
        const { store, channel, recipientId, privacy } = this.opts;
        privacy?.assertConsented('iap.verify');
        const receipt = this.checkProduct(orderId, productId);
        const terminal = receipt?.status === 'committed';
        const ownedTicket =
            channelToken &&
            store.journal
                .get(this.tickets)
                .some(
                    (tx) =>
                        tx.verified &&
                        tx.orderId === orderId &&
                        tx.productId === productId &&
                        tx.channelToken === channelToken,
                );
        if (terminal && (!channelToken || ownedTicket)) return this.finish(orderId, 'duplicate', channelToken);

        let decision: ServerVerifyDecision;
        try {
            decision = await this.opts.verifyWithServer(orderId, productId, channelToken);
        } catch {
            return this.result(orderId, 'pending-recovery');
        }
        if (
            (decision?.status !== 'valid' && decision?.status !== 'invalid-or-cancelled') ||
            decision.recipientId !== recipientId
        )
            return this.result(orderId, 'pending-recovery');

        // 关闭期间只保留未完成的票据，下一会话重新验单。迟到的成功结果不能发奖。
        if (this.session?.closed) return this.result(orderId, 'pending-recovery');
        privacy?.assertConsented('iap.verify');
        const status = store.journal.transaction(() => {
            const current = this.checkProduct(orderId, productId);
            if (channelToken) this.saveTicket({ orderId, productId, channelToken }, true);
            if (current?.status === 'committed') return 'duplicate';
            const payload = current ? current.payload : this.opts.buildFallbackPayload(productId, orderId);
            const input = { orderId, productId, channel, payload, nowMs: this.opts.nowMs?.() };
            if (decision.status === 'invalid-or-cancelled') {
                if (current?.status === 'cancelled') return 'cancelled';
                if (!current) store.prepareOrder(input);
                store.reconcilePending(
                    (r) => (r.orderId === orderId ? { action: 'cancel' } : { action: 'keep' }),
                    input.nowMs,
                );
                return 'cancelled';
            }
            const grant = { ...input, applyState: (state: TState) => this.opts.applyGrant(state, payload, productId) };
            return (current?.status === 'cancelled' ? store.restoreCancelledOrder(grant) : store.commitOrder(grant))
                .status;
        });
        return this.finish(orderId, status, channelToken);
    }

    /** 核对平台未完成交易、本地待确认票据及订单，返回此次得到提交或取消结果的数量。 */
    async recoverPendingOrders(): Promise<number> {
        this.assertOpen();
        this.opts.privacy?.assertConsented('iap.recoverPendingOrders');
        if (!this.recoveringPromise) {
            this.recoveringPromise = this.runRecoveryPass().finally(() => {
                this.recoveringPromise = null;
            });
            this.session?.track(this.recoveringPromise);
        }
        return this.recoveringPromise;
    }

    private async runRecoveryPass(): Promise<number> {
        const { store, driver, channel } = this.opts;
        const report = this.opts.onRecoveryError ?? ((id, error) => console.error('[Forge] IAP recovery', id, error));
        const platform = await driver.queryUnfinishedTransactions().catch((error) => {
            report(channel, error);
            return [];
        });
        if (this.session?.closed) return 0;
        const tickets = this.pendingTickets(platform);
        const pending: { orderId: string; productId: string; channelToken?: string }[] = [];
        for (const receipt of store.listPending())
            if (receipt.channel === channel && !tickets.has(receipt.orderId)) pending.push(receipt);
        for (const group of tickets.values()) for (const tx of group.values()) pending.push(tx);
        const resolved = new Set<string>();
        for (const tx of pending) {
            if (this.session?.closed) break;
            if (this.inFlightByOrder.has(tx.orderId)) continue;
            try {
                const result = await this.runOrder(tx.orderId, () =>
                    this.settle(tx.orderId, tx.productId, tx.channelToken),
                );
                if (result.status === 'committed' || result.status === 'cancelled') resolved.add(tx.orderId);
            } catch (error) {
                report(tx.orderId, error);
            }
        }
        return resolved.size;
    }
}
