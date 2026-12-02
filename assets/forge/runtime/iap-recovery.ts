import type { NotPromise, PrivacyGateContract, ReceiptStoreContract } from '../contracts';
import { forgeInvariant } from '../core/errors';

/* ============================================================================
 * 2. IapRecoveryMachine — Pending Purchase Confirmation & Crash Recovery
 * ========================================================================== */

export interface PlatformIapTransaction {
    readonly orderId: string;
    readonly productId: string;
    readonly channelToken: string;
}

export type CashierInvokeResult =
    | { readonly status: 'paid'; readonly channelToken: string }
    | { readonly status: 'cancelled' }
    | { readonly status: 'pending-external' };

export type ServerVerifyDecision =
    | { readonly status: 'valid' }
    | { readonly status: 'invalid-or-cancelled' }
    | { readonly status: 'retry-later'; readonly reason?: string };

export interface IapPlatformDriver {
    requestPayment(orderId: string, productId: string): Promise<CashierInvokeResult>;
    queryUnfinishedTransactions(): Promise<readonly PlatformIapTransaction[]>;
    finishTransaction(orderId: string, channelToken: string): Promise<void>;
}

export interface IapRecoveryMachineOptions<TState, TPayload> {
    readonly store: ReceiptStoreContract<TState>;
    readonly channel: string;
    readonly driver: IapPlatformDriver;
    readonly verifyWithServer: (
        orderId: string,
        productId: string,
        channelToken?: string,
    ) => Promise<ServerVerifyDecision>;
    readonly applyGrant: (currentState: TState, payload: TPayload, productId: string) => NotPromise<TState>;
    readonly buildFallbackPayload: (productId: string, orderId: string) => TPayload;
    readonly privacy?: PrivacyGateContract;
    readonly nowMs?: () => number;
}

export interface IapPurchaseResult<TState> {
    readonly status: 'committed' | 'duplicate' | 'cancelled' | 'pending-recovery';
    readonly orderId: string;
    readonly state: TState;
}

export class IapRecoveryMachine<TState, TPayload = unknown> {
    private readonly inFlightByOrder = new Map<string, Promise<IapPurchaseResult<TState>>>();
    private readonly pendingAckOrders = new Set<string>();
    private recoveringPromise: Promise<number> | null = null;

    constructor(private readonly opts: IapRecoveryMachineOptions<TState, TPayload>) {}

    async purchase(orderId: string, productId: string, payload: TPayload): Promise<IapPurchaseResult<TState>> {
        this.opts.privacy?.assertConsented('iap.purchase');
        const active = this.inFlightByOrder.get(orderId);
        if (active) {
            const result = await active;
            this.checkProduct(orderId, productId);
            return result.status === 'committed' ? { ...result, status: 'duplicate' } : result;
        }
        return this.runOrder(orderId, () => this.executePurchase(orderId, productId, payload));
    }

    private runOrder(orderId: string, work: () => Promise<IapPurchaseResult<TState>>) {
        const task = Promise.resolve()
            .then(work)
            .finally(() => this.inFlightByOrder.delete(orderId));
        this.inFlightByOrder.set(orderId, task);
        return task;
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

    private result(orderId: string, status: IapPurchaseResult<TState>['status']): IapPurchaseResult<TState> {
        return { orderId, status, state: this.opts.store.getState() };
    }

    private async executePurchase(
        orderId: string,
        productId: string,
        payload: TPayload,
    ): Promise<IapPurchaseResult<TState>> {
        this.opts.privacy?.assertConsented('iap.purchase');
        const existing = this.checkProduct(orderId, productId);
        if (existing) {
            let transactions: readonly PlatformIapTransaction[];
            try {
                transactions = await this.opts.driver.queryUnfinishedTransactions();
            } catch {
                if (existing.status === 'pending' || this.pendingAckOrders.has(orderId)) {
                    return this.result(orderId, 'pending-recovery');
                }
                return this.result(orderId, existing.status === 'committed' ? 'duplicate' : 'cancelled');
            }
            const tx = transactions.find((item) => item.orderId === orderId);
            if (tx) this.checkProduct(orderId, tx.productId);
            if (existing.status !== 'pending') {
                if (tx && !(await this.acknowledge(orderId, tx.channelToken))) {
                    return this.result(orderId, 'pending-recovery');
                }
                return this.result(orderId, existing.status === 'committed' ? 'duplicate' : 'cancelled');
            }
            return this.verifyAndSettle(orderId, productId, existing.payload, tx?.channelToken);
        }
        this.opts.store.prepareOrder<TPayload>({
            orderId,
            channel: this.opts.channel,
            productId,
            payload,
            nowMs: this.opts.nowMs?.() ?? Date.now(),
        });
        let cashier: CashierInvokeResult;
        try {
            cashier = await this.opts.driver.requestPayment(orderId, productId);
        } catch {
            return this.result(orderId, 'pending-recovery');
        }
        if (cashier.status === 'pending-external') return this.result(orderId, 'pending-recovery');
        if (cashier.status === 'cancelled') {
            this.cancelOrder(orderId);
            return this.result(orderId, 'cancelled');
        }
        return this.verifyAndSettle(orderId, productId, payload, cashier.channelToken);
    }

    private cancelOrder(orderId: string): void {
        this.opts.store.reconcilePending(
            (rec) => (rec.orderId === orderId ? { action: 'cancel' } : { action: 'keep' }),
            this.opts.nowMs?.() ?? Date.now(),
        );
    }

    private async acknowledge(orderId: string, token: string): Promise<boolean> {
        this.opts.privacy?.assertConsented('iap.finishTransaction');
        try {
            await this.opts.driver.finishTransaction(orderId, token);
            this.pendingAckOrders.delete(orderId);
            return true;
        } catch {
            // The channel keeps this transaction unfinished and presents it again on retry or recovery.
            this.pendingAckOrders.add(orderId);
            return false;
        }
    }

    private async verifyAndSettle(
        orderId: string,
        productId: string,
        payload: TPayload,
        channelToken?: string,
    ): Promise<IapPurchaseResult<TState>> {
        this.opts.privacy?.assertConsented('iap.verify');
        let decision: ServerVerifyDecision;
        try {
            decision = await this.opts.verifyWithServer(orderId, productId, channelToken);
        } catch {
            decision = { status: 'retry-later' };
        }

        if (decision.status === 'retry-later') {
            return { status: 'pending-recovery', orderId, state: this.opts.store.getState() };
        }

        if (decision.status === 'invalid-or-cancelled') {
            this.cancelOrder(orderId);
            if (channelToken && !(await this.acknowledge(orderId, channelToken)))
                return this.result(orderId, 'pending-recovery');
            return this.result(orderId, 'cancelled');
        }

        const outcome = this.opts.store.commitOrder<TPayload>({
            orderId,
            channel: this.opts.channel,
            productId,
            payload,
            nowMs: this.opts.nowMs?.() ?? Date.now(),
            applyState: (s) => this.opts.applyGrant(s, payload, productId),
        });

        if (channelToken && !(await this.acknowledge(orderId, channelToken)))
            return this.result(orderId, 'pending-recovery');
        return {
            status: outcome.status,
            orderId,
            state: outcome.state,
        };
    }

    /**
     * Reconciles all unfinished platform transactions + local `pending` receipts on launch / resume.
     * Returns number of orders newly committed or durably closed.
     */
    async recoverPendingOrders(): Promise<number> {
        this.opts.privacy?.assertConsented('iap.recoverPendingOrders');
        if (this.recoveringPromise) return this.recoveringPromise;
        this.recoveringPromise = this.runRecoveryPass().finally(() => {
            this.recoveringPromise = null;
        });
        return this.recoveringPromise;
    }

    private async runRecoveryPass(): Promise<number> {
        const platformTxList = await this.opts.driver.queryUnfinishedTransactions();
        let count = 0;
        const seen = new Set<string>();
        for (const tx of platformTxList) {
            seen.add(tx.orderId);
            const active = this.inFlightByOrder.get(tx.orderId);
            // An active purchase owns verification and acknowledgement for its order.
            if (active) continue;
            const result = await this.runOrder(tx.orderId, async () => {
                const existing = this.checkProduct(tx.orderId, tx.productId);
                if (existing && existing.status !== 'pending') {
                    const ok = await this.acknowledge(tx.orderId, tx.channelToken);
                    return this.result(tx.orderId, ok ? existing.status : 'pending-recovery');
                }
                const payload = existing ? existing.payload : this.opts.buildFallbackPayload(tx.productId, tx.orderId);
                if (!existing)
                    this.opts.store.prepareOrder({
                        ...tx,
                        channel: this.opts.channel,
                        payload,
                        nowMs: this.opts.nowMs?.() ?? Date.now(),
                    });
                return this.verifyAndSettle(tx.orderId, tx.productId, payload, tx.channelToken);
            });
            if (result.status === 'committed' || result.status === 'cancelled') count++;
        }
        for (const rec of this.opts.store.listPending()) {
            if (rec.channel !== this.opts.channel || seen.has(rec.orderId) || this.inFlightByOrder.has(rec.orderId))
                continue;
            const result = await this.runOrder(rec.orderId, () =>
                this.verifyAndSettle(rec.orderId, rec.productId, rec.payload as TPayload),
            );
            if (result.status === 'committed' || result.status === 'cancelled') count++;
        }
        return count;
    }
}
