import type { PersistKey, ReadonlySignal, ReceiptRecord, Signal } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant, signal, untracked } from '@forge/core';
import { WalletLedger } from '@code/shared/wallet/WalletLedger';
import type { ShopItem } from '@code/shared/contracts/cfg/schema';

type Item = Pick<ShopItem, 'id' | 'costGold' | 'rewardDiamonds'>;
type Quote = { costGold: number; rewardDiamonds: number; firstPurchaseBonus?: boolean };
type Purchase =
    | { status: 'purchased' | 'already-purchased'; rewardDiamonds: number }
    | { status: 'insufficient-gold' | 'pending-recovery' };
type Qualification = boolean | 'pending-recovery';

const isAmount = (value: number) => Number.isSafeInteger(value) && value >= 0;
function quotedReward(item: Item, alreadyPurchased: boolean): number {
    return item.rewardDiamonds * (alreadyPurchased ? 1 : 2);
}

function firstPurchaseKey(product: string): PersistKey<boolean> {
    return {
        id: 'shop.first-purchase/' + encodeURIComponent(product),
        version: 1,
        defaultValue: () => false,
        validate: (value): value is boolean => typeof value === 'boolean',
    };
}

export class AccountStore {
    readonly wallet: WalletLedger;
    readonly gold;
    readonly diamonds;
    private static readonly qualifications = new WeakMap<
        TransactionalPersistStore,
        Map<string, Signal<Qualification>>
    >();
    private daily?: { id: string; status: ReadonlySignal<Qualification> };
    private readonly flags: Map<string, Signal<Qualification>>;

    constructor(
        wallet: WalletLedger | TransactionalPersistStore,
        private readonly currentDayKey: () => string = () => new Date().toISOString().slice(0, 10),
    ) {
        this.wallet = wallet instanceof WalletLedger ? wallet : new WalletLedger(wallet);
        this.gold = this.wallet.gold;
        this.diamonds = this.wallet.diamonds;
        const journal = this.wallet.journal;
        this.flags = AccountStore.qualifications.get(journal) ?? new Map();
        AccountStore.qualifications.set(journal, this.flags);
    }
    reserveActionId() {
        return this.wallet.reserveActionId();
    }
    settleBattleReward(runId: number, earnedGold: number) {
        return this.wallet.settleBattleReward(runId, earnedGold);
    }

    private flag(key: string, load: () => Qualification) {
        let value = this.flags.get(key);
        if (!value) {
            value = signal(untracked(load));
            this.flags.set(key, value);
        }
        return value;
    }
    private readDailyClaim(id: string, observe = false): Qualification {
        try {
            const receipts = this.wallet.receipts;
            return !!(observe ? receipts.observeReceipt(id) : receipts.getReceipt(id));
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS')
                return 'pending-recovery';
            throw error;
        }
    }
    dailyFreeStatus(): 'available' | 'claimed' | 'pending-recovery' {
        const id = 'daily_free:' + this.currentDayKey();
        if (this.daily?.id !== id) this.daily = { id, status: computed(() => this.readDailyClaim(id, true)) };
        const status = this.daily.status();
        if (status === 'pending-recovery') return status;
        return status ? 'claimed' : 'available';
    }
    canClaimDailyFree(): boolean {
        return this.dailyFreeStatus() === 'available';
    }
    claimDailyFree(rewardDiamonds: number): 'claimed' | 'already-claimed' | 'pending-recovery' {
        forgeInvariant(isAmount(rewardDiamonds) && rewardDiamonds > 0, 'SHOP_REWARD_INVALID', 'Invalid free reward');
        const today = this.currentDayKey();
        const orderId = 'daily_free:' + today;
        const { journal, receipts } = this.wallet;
        return journal.transaction(() => {
            const previous = this.readDailyClaim(orderId);
            if (previous) {
                return previous === true ? 'already-claimed' : previous;
            }
            journal.commitReceipt(receipts, {
                orderId,
                channel: 'shop.free',
                productId: 'daily_free',
                payload: { today, rewardDiamonds },
                applyState: (state) => ({ ...state, diamonds: state.diamonds + rewardDiamonds }),
            });
            return 'claimed';
        });
    }

    private purchaseQualification(key: PersistKey<boolean>): Qualification {
        const saved = this.wallet.journal.read(key);
        return 'value' in saved ? saved.value : 'pending-recovery';
    }

    rewardFor(item: Item): number | 'pending-recovery' {
        const key = firstPurchaseKey(item.id);
        const bought = this.flag(key.id, () => this.purchaseQualification(key))();
        return bought === 'pending-recovery' ? bought : quotedReward(item, bought);
    }

    buy(order: number, item: Item): Purchase {
        const { receipts, journal } = this.wallet;
        const orderId = 'shop.gold:' + order;
        const key = firstPurchaseKey(item.id);
        const bought = this.flag(key.id, () => this.purchaseQualification(key));
        try {
            return journal.transaction(() => {
                let existing: ReceiptRecord<Quote> | undefined;
                try {
                    existing = receipts.getReceipt<Quote>(orderId);
                } catch (error) {
                    if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS')
                        return { status: 'pending-recovery' };
                    throw error;
                }
                forgeInvariant(
                    !existing || (existing.productId === item.id && existing.channel === 'shop.gold'),
                    'FORGE_RECEIPT_CONFLICT',
                    'Order belongs to another product',
                );
                if (existing?.status === 'committed') {
                    if (typeof existing.payload.firstPurchaseBonus === 'boolean') {
                        const marker = journal.read(key);
                        if (marker.status !== 'incompatible' && (!('value' in marker) || !marker.value)) {
                            journal.set(key, true);
                            bought.set(true);
                        }
                    }
                    return { status: 'already-purchased', rewardDiamonds: existing.payload.rewardDiamonds };
                }
                const qualification = this.purchaseQualification(key);
                if (qualification === 'pending-recovery') {
                    bought.set(qualification);
                    return { status: qualification };
                }
                const quote = existing?.payload ?? {
                    costGold: item.costGold,
                    rewardDiamonds: quotedReward(item, qualification),
                    firstPurchaseBonus: !qualification,
                };
                forgeInvariant(
                    isAmount(quote.costGold) && isAmount(quote.rewardDiamonds),
                    'SHOP_PRICE_INVALID',
                    'Invalid shop price',
                );
                journal.commitReceipt(receipts, {
                    orderId,
                    channel: 'shop.gold',
                    productId: item.id,
                    payload: quote,
                    applyState: (state) => {
                        if (state.gold < quote.costGold)
                            throw new ForgeError('SHOP_INSUFFICIENT_GOLD', 'Insufficient gold');
                        return {
                            ...state,
                            gold: state.gold - quote.costGold,
                            diamonds: state.diamonds + quote.rewardDiamonds,
                        };
                    },
                });
                journal.set(key, true);
                bought.set(true);
                return { status: 'purchased', rewardDiamonds: quote.rewardDiamonds };
            });
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'SHOP_INSUFFICIENT_GOLD')
                return { status: 'insufficient-gold' };
            throw error;
        }
    }

    buyWithGold(order: number, id: string, costGold: number, rewardDiamonds: number): Purchase['status'] {
        return this.buy(order, { id, costGold, rewardDiamonds }).status;
    }
}
