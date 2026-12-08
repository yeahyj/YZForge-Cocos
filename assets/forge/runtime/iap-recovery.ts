import type { NotPromise, PersistKey, PrivacyGateContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';
import type { ReceiptStore } from '../core/storage-receipts';

export interface PlatformIapTransaction {
    readonly orderId: string;
    readonly productId: string;
    readonly channelToken: string;
}

interface WalletTicket extends PlatformIapTransaction {
    readonly verified: boolean;
}

export type CashierInvokeResult =
    | { readonly status: 'paid'; readonly channelToken: string }
    | { readonly status: 'cancelled' }
    | { readonly status: 'pending-external' };

export type ServerVerifyDecision =
    | { readonly status: 'valid' | 'invalid-or-cancelled'; readonly recipientId: string }
    | { readonly status: 'retry-later'; readonly reason?: string };

type RequestPayment = (orderId: string, productId: string) => Promise<CashierInvokeResult>;

export interface IapPlatformDriver {
    /** Admit the operation before it durably prepares an order and invokes the channel. */
    presentCashier(use: (pay: RequestPayment) => Promise<CashierInvokeResult>): Promise<CashierInvokeResult>;
    queryUnfinishedTransactions(): Promise<readonly PlatformIapTransaction[]>;
    finishTransaction(orderId: string, channelToken: string): Promise<void>;
}

export interface IapRecoveryMachineOptions<TState, TPayload> {
    readonly store: ReceiptStore<TState>;
    /** Stable server-side identity of the wallet receiving the entitlement. */
    readonly recipientId: string;
    readonly channel: string;
    readonly driver: IapPlatformDriver;
    readonly onRecoveryError?: (orderId: string, error: unknown) => void;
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
    readonly status: 'committed' | 'duplicate' | 'cancelled' | 'busy' | 'pending-recovery';
    readonly orderId: string;
    readonly state: TState;
}

export class IapRecoveryMachine<TState, TPayload = unknown> {
    private readonly inFlightByOrder = new Map<string, Promise<IapPurchaseResult<TState>>>();
    private readonly tickets: PersistKey<readonly WalletTicket[]>;
    private readonly legacyTickets: PersistKey<readonly PlatformIapTransaction[]>;
    private recoveringPromise: Promise<number> | null = null;

    constructor(private readonly opts: IapRecoveryMachineOptions<TState, TPayload>) {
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
        this.legacyTickets = {
            id: 'iap.tokens/' + encodeURIComponent(channel),
            version: 1,
            defaultValue: () => [],
            validate: (value): value is readonly PlatformIapTransaction[] =>
                Array.isArray(value) &&
                value.every(
                    (tx) =>
                        tx &&
                        typeof tx.orderId === 'string' &&
                        typeof tx.productId === 'string' &&
                        typeof tx.channelToken === 'string',
                ),
        };
        this.tickets = {
            ...this.legacyTickets,
            id: this.legacyTickets.id + '/' + ledger + '/' + encodeURIComponent(recipientId),
            defaultValue: () => [],
            validate: (value): value is readonly WalletTicket[] =>
                this.legacyTickets.validate(value) &&
                value.every((tx) => 'verified' in tx && typeof tx.verified === 'boolean'),
        };
    }

    private saveTicket(tx: PlatformIapTransaction, verified: boolean): void {
        const journal = this.opts.store.journal;
        journal.transaction(() => {
            const saved = journal.get(this.tickets);
            if (
                saved.some(
                    (item) =>
                        item.orderId === tx.orderId &&
                        item.channelToken === tx.channelToken &&
                        item.productId === tx.productId &&
                        (item.verified || !verified),
                )
            )
                return;
            journal.set(this.tickets, [...saved.filter((item) => item.orderId !== tx.orderId), { ...tx, verified }]);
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

    async purchase(orderId: string, productId: string, payload: TPayload): Promise<IapPurchaseResult<TState>> {
        this.opts.privacy?.assertConsented('iap.purchase');
        const active = this.inFlightByOrder.get(orderId);
        if (active) {
            const result = await active;
            try {
                this.checkProduct(orderId, productId);
            } catch (error) {
                if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS')
                    return this.result(orderId, 'pending-recovery');
                throw error;
            }
            return result.status === 'committed' ? this.result(orderId, 'duplicate') : result;
        }
        return this.runOrder(orderId, () => this.executePurchase(orderId, productId, payload));
    }

    private runOrder(orderId: string, work: () => Promise<IapPurchaseResult<TState>>) {
        const task = Promise.resolve()
            .then(work)
            .catch((error: unknown) => {
                if (!(error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS')) throw error;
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
            const tx = this.pendingTickets(platform).get(orderId);
            if (tx) this.checkProduct(orderId, tx.productId);
            return this.settle(orderId, productId, tx?.channelToken);
        }
        let invoked = false;
        let cashier: CashierInvokeResult;
        try {
            cashier = await driver.presentCashier(async (pay) => {
                privacy?.assertConsented('iap.purchase');
                if (this.checkProduct(orderId, productId)) return { status: 'pending-external' };
                store.prepareOrder({ orderId, productId, channel, payload, nowMs: this.opts.nowMs?.() });
                invoked = true;
                return pay(orderId, productId);
            });
        } catch (error) {
            if (invoked) return this.result(orderId, 'pending-recovery');
            if (error instanceof ForgeError && error.code === 'SDK_BUSY') return this.result(orderId, 'busy');
            throw error;
        }
        if (cashier.status === 'cancelled') return this.result(orderId, 'cancelled');
        if (cashier.status === 'pending-external') return this.result(orderId, 'pending-recovery');
        this.saveTicket({ orderId, productId, channelToken: cashier.channelToken }, false);
        return this.settle(orderId, productId, cashier.channelToken);
    }

    private pendingTickets(platform: readonly PlatformIapTransaction[]) {
        const { store, channel } = this.opts;
        const byId = new Map<string, PlatformIapTransaction>();
        for (const tx of store.journal.get(this.legacyTickets)) {
            try {
                const receipt = store.getReceipt(tx.orderId);
                if (receipt?.channel === channel && receipt.productId === tx.productId) byId.set(tx.orderId, tx);
            } catch (error) {
                if (!(error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS')) throw error;
                this.opts.onRecoveryError?.(tx.orderId, error);
            }
        }
        for (const tx of platform) byId.set(tx.orderId, tx);
        for (const tx of store.journal.get(this.tickets)) {
            if (tx.verified || !byId.has(tx.orderId)) byId.set(tx.orderId, tx);
        }
        return byId;
    }

    private async finish(orderId: string, status: IapPurchaseResult<TState>['status'], token?: string) {
        if (token) {
            this.opts.privacy?.assertConsented('iap.finishTransaction');
            const { journal } = this.opts.store;
            try {
                await this.opts.driver.finishTransaction(orderId, token);
                journal.transaction(() => {
                    const removeFinished = <T extends PlatformIapTransaction>(key: PersistKey<readonly T[]>) => {
                        const saved = journal.get(key);
                        const kept = saved.filter((item) => item.orderId !== orderId || item.channelToken !== token);
                        if (saved.length !== kept.length) journal.set(key, kept);
                    };
                    removeFinished(this.tickets);
                    removeFinished(this.legacyTickets);
                });
            } catch {
                return this.result(orderId, 'pending-recovery');
            }
        }
        return this.result(orderId, status);
    }

    private async settle(orderId: string, productId: string, channelToken?: string) {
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
        if (decision.status === 'retry-later' || decision.recipientId !== recipientId)
            return this.result(orderId, 'pending-recovery');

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

    /** Reconcile platform transactions, unacknowledged tickets and locally pending receipts. */
    async recoverPendingOrders(): Promise<number> {
        this.opts.privacy?.assertConsented('iap.recoverPendingOrders');
        if (!this.recoveringPromise)
            this.recoveringPromise = this.runRecoveryPass().finally(() => {
                this.recoveringPromise = null;
            });
        return this.recoveringPromise;
    }

    private async runRecoveryPass(): Promise<number> {
        const { store, driver, channel } = this.opts;
        const report = this.opts.onRecoveryError ?? ((id, error) => console.error('[Forge] IAP recovery', id, error));
        const platform = await driver.queryUnfinishedTransactions().catch((error) => {
            report(channel, error);
            return [];
        });
        const pending = new Map<string, { orderId: string; productId: string; channelToken?: string }>();
        for (const receipt of store.listPending())
            if (receipt.channel === channel) pending.set(receipt.orderId, receipt);
        for (const [id, tx] of this.pendingTickets(platform)) pending.set(id, tx);
        let count = 0;
        for (const tx of pending.values()) {
            if (this.inFlightByOrder.has(tx.orderId)) continue;
            try {
                const result = await this.runOrder(tx.orderId, () =>
                    this.settle(tx.orderId, tx.productId, tx.channelToken),
                );
                if (result.status === 'committed' || result.status === 'cancelled') count++;
            } catch (error) {
                report(tx.orderId, error);
            }
        }
        return count;
    }
}
