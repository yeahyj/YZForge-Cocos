import type { PersistKey, ReadonlySignal, ReceiptRecord, Signal } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant, signal, untracked } from '@forge/core';
import { WalletLedger } from '@code/shared/wallet/WalletLedger';
import type { ShopItem } from '@code/shared/contracts/cfg/schema';

/** 商店兑换所需的最少配表字段，可直接传入一行 ShopItem。 */
type Item = Pick<ShopItem, 'id' | 'costGold' | 'rewardDiamonds'>;
/** 保存在订单收据中的实际报价，重试时沿用这一份。 */
type Quote = {
    /** 本单实际扣除的金币数。 */
    costGold: number;
    /** 本单实际到账的钻石数，包含适用的首购加成。 */
    rewardDiamonds: number;
    /** 该报价是否采用首购双倍，缺失表示旧版报价。 */
    firstPurchaseBonus?: boolean;
};
/** 商店兑换结果。成功和已购携带实际钻石数，余额不足和待核对用于显示对应提示。 */
type Purchase =
    | { status: 'purchased' | 'already-purchased'; rewardDiamonds: number }
    | { status: 'insufficient-gold' | 'pending-recovery' };
/** 资格查询结果。布尔值表示能确定的记录，pending-recovery 表示此项需要核对。 */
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

/** 大厅的购物与每日补给规则。用 buy(order, item) 兑换，重试同一笔业务要沿用 order。返回值带实发钻石数或待核对原因。 */
export class AccountStore {
    /** 与战斗共用的钱包账本。 */
    readonly wallet: WalletLedger;
    /** 可订阅的金币余额。 */
    readonly gold;
    /** 可订阅的钻石余额。 */
    readonly diamonds;
    private static readonly qualifications = new WeakMap<
        TransactionalPersistStore,
        Map<string, Signal<Qualification>>
    >();
    private daily?: { id: string; status: ReadonlySignal<Qualification> };
    private readonly flags: Map<string, Signal<Qualification>>;

    /** 传入钱包或事务存档。currentDayKey 决定补给按哪一天结算，可注入项目的日历时钟。 */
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
    /** 预留一个跨重启唯一的操作编号，开始新兑换或新一局时调用。 */
    reserveActionId() {
        return this.wallet.reserveActionId();
    }
    /** 按局号尝试发放金币，首次实际发放返回 true。需要待核对信息的战斗页面使用钱包的 settleBattle。 */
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
    /** 查询当日补给是可领、已领还是待核对，可以驱动按钮文字。 */
    dailyFreeStatus(): 'available' | 'claimed' | 'pending-recovery' {
        const id = 'daily_free:' + this.currentDayKey();
        if (this.daily?.id !== id) this.daily = { id, status: computed(() => this.readDailyClaim(id, true)) };
        const status = this.daily.status();
        if (status === 'pending-recovery') return status;
        return status ? 'claimed' : 'available';
    }
    /** 当日补给确定可领取时返回 true，可作为红点条件。 */
    canClaimDailyFree(): boolean {
        return this.dailyFreeStatus() === 'available';
    }
    /** 原子提交当日补给。返回领取成功、已经领取或旧单待核对。 */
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

    /** 查询该商品当前可实发的钻石数，首购资格损坏时返回 pending-recovery。 */
    rewardFor(item: Item): number | 'pending-recovery' {
        const key = firstPurchaseKey(item.id);
        const bought = this.flag(key.id, () => this.purchaseQualification(key))();
        return bought === 'pending-recovery' ? bought : quotedReward(item, bought);
    }

    /** 传入固定订单号和商品配置。成功时扣金币并发钻石，重复订单返回原报价。 */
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

    /** 供单独传商品 ID、价格和奖励的调用方使用，仅返回购买状态。 */
    buyWithGold(order: number, id: string, costGold: number, rewardDiamonds: number): Purchase['status'] {
        return this.buy(order, { id, costGold, rewardDiamonds }).status;
    }
}
