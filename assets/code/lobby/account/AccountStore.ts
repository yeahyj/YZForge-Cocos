import type { PersistKey, PersistStoreContract, ReadonlySignal, StorageBackend } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant, signal } from '@forge/core';

export interface WalletLedgerState {
    readonly gold: number;
    readonly diamonds: number;
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function validWalletState(raw: unknown): raw is WalletLedgerState {
    if (!raw || typeof raw !== 'object') return false;
    const rec = raw as Record<string, unknown>;
    return isNonNegInt(rec.gold) && isNonNegInt(rec.diamonds);
}

const DailyFreeDayKey: PersistKey<string> = {
    id: 'account.free_day',
    version: 1,
    defaultValue: () => '',
    validate: (v): v is string => typeof v === 'string',
};

const ActionSequenceKey: PersistKey<number> = {
    id: 'account.action_sequence',
    version: 1,
    defaultValue: () => 0,
    validate: isNonNegInt,
};

/**
 * Canonical Signal Store backed by `TransactionalPersistStore` + `ReceiptStore`.
 * - Economy balances (`gold`, `diamonds`) commit atomically with idempotent receipt records.
 * - Peripheral flags (`DailyFreeDayKey`) share the same atomic transaction on claim.
 * - Zero `*Service` wrapper classes needed: ViewModels depend directly on `AccountStore`.
 */
export class AccountStore {
    private readonly txStore: TransactionalPersistStore;
    private readonly ledger;
    private readonly freeDaySig;

    readonly gold: ReadonlySignal<number>;
    readonly diamonds: ReadonlySignal<number>;

    constructor(
        disk: StorageBackend,
        persist?: PersistStoreContract,
        private readonly currentDayKey: () => string = () => new Date().toISOString().slice(0, 10),
    ) {
        this.txStore = new TransactionalPersistStore(disk, 'yzforge:', persist);
        this.ledger = this.txStore.openLedger<WalletLedgerState>({
            ledgerId: 'account.wallet',
            version: 1,
            initialState: () => ({ gold: 50, diamonds: 0 }),
            validateState: validWalletState,
        });
        this.freeDaySig = signal(this.txStore.get(DailyFreeDayKey));
        this.gold = computed(() => this.ledger.state().gold);
        this.diamonds = computed(() => this.ledger.state().diamonds);
    }

    reserveActionId(): number {
        return this.txStore.transaction(() => {
            const next = this.txStore.get(ActionSequenceKey) + 1;
            this.txStore.set(ActionSequenceKey, next);
            return next;
        });
    }

    canClaimDailyFree(): boolean {
        return this.freeDaySig() !== this.currentDayKey();
    }

    claimDailyFree(rewardDiamonds: number): 'claimed' | 'already-claimed' {
        forgeInvariant(isNonNegInt(rewardDiamonds) && rewardDiamonds > 0, 'SHOP_REWARD_INVALID', 'Invalid free reward');
        const today = this.currentDayKey();
        if (this.freeDaySig.peek() === today) return 'already-claimed';

        const orderId = `daily_free:${today}`;
        const outcome = this.txStore.commitReceipt(
            this.ledger,
            {
                orderId,
                channel: 'shop.free',
                productId: 'daily_free',
                payload: { today, rewardDiamonds },
                applyState: (state) => ({
                    ...state,
                    diamonds: state.diamonds + rewardDiamonds,
                }),
            },
            () => {
                this.txStore.set(DailyFreeDayKey, today);
                this.freeDaySig.set(today);
            },
        );
        return outcome.status === 'committed' ? 'claimed' : 'already-claimed';
    }

    buyWithGold(
        orderId: number,
        itemId: string,
        costGold: number,
        rewardDiamonds: number,
    ): 'purchased' | 'already-purchased' | 'insufficient-gold' {
        forgeInvariant(isNonNegInt(costGold) && isNonNegInt(rewardDiamonds), 'SHOP_PRICE_INVALID', 'Invalid shop cost');
        try {
            const outcome = this.txStore.commitReceipt(this.ledger, {
                orderId: `shop.gold:${orderId}`,
                channel: 'shop.gold',
                productId: itemId,
                payload: { costGold, rewardDiamonds },
                applyState: (state) => {
                    if (state.gold < costGold) throw new ForgeError('SHOP_INSUFFICIENT_GOLD', 'Insufficient gold');
                    return { gold: state.gold - costGold, diamonds: state.diamonds + rewardDiamonds };
                },
            });
            return outcome.status === 'committed' ? 'purchased' : 'already-purchased';
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'SHOP_INSUFFICIENT_GOLD') return 'insufficient-gold';
            throw error;
        }
    }

    settleBattleReward(runId: number, earnedGold: number): boolean {
        forgeInvariant(isNonNegInt(earnedGold), 'BATTLE_REWARD_INVALID', 'Invalid settlement');
        if (earnedGold === 0) return false;
        const outcome = this.txStore.commitReceipt(this.ledger, {
            orderId: `battle:${runId}`,
            channel: 'battle',
            productId: 'stage_clear',
            payload: earnedGold,
            applyState: (state) => ({
                ...state,
                gold: state.gold + earnedGold,
            }),
        });
        return outcome.status === 'committed';
    }
}
