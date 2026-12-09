import type { PersistKey, ReadonlySignal, ReceiptRecord, Signal } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant, signal, untracked } from '@forge/core';
import {
    WalletLedger,
    creditCurrency,
    debitCurrency,
    readCurrencyBalance,
    type WalletLedgerState,
} from '@code/shared/wallet/WalletLedger';
import {
    CurrencyId,
    LimitCycle,
    PayCurrency,
    PayFree,
    RuleFirstBonus,
    RuleLimit,
    RuleUnlockAfter,
    type ShopItem,
    type TbShopItems,
} from '@code/shared/contracts/cfg/schema';

/** 持久化在订单收据中的货币数量快照。 */
export interface CurrencyAmountSnapshot {
    readonly currency: CurrencyId;
    readonly amount: number;
}

/** 保存在付费订单收据中的原始报价，重试同一订单时沿用该报价。 */
export interface ShopOrderQuote {
    readonly payment: CurrencyAmountSnapshot;
    readonly reward: CurrencyAmountSnapshot;
    readonly firstBonusApplied?: boolean;
}

/** 商品当前的可购资格与展示元数据（完全由配表规则与持久化记录派生）。 */
export interface GoodsInspection {
    readonly status: 'available' | 'insufficient-currency' | 'locked' | 'sold-out' | 'pending-recovery';
    readonly effectiveReward: CurrencyAmountSnapshot;
    readonly bonusMultiplier: number;
    readonly isFirstBonusActive: boolean;
    readonly limit: { readonly cycle: LimitCycle; readonly used: number; readonly max: number } | null;
    readonly lockedByGoodsId: number | null;
    readonly missingCurrency: { readonly currency: CurrencyId; readonly shortfall: number } | null;
}

/** 商店领取或购买的原子执行结果。 */
export type PurchaseOutcome =
    | { readonly status: 'purchased' | 'already-purchased'; readonly reward: CurrencyAmountSnapshot }
    | { readonly status: 'insufficient-currency'; readonly currency: CurrencyId; readonly shortfall: number }
    | { readonly status: 'locked'; readonly requiredGoodsId: number }
    | { readonly status: 'limit-reached'; readonly cycle: LimitCycle }
    | { readonly status: 'pending-recovery' };

type CountState = number | 'pending-recovery';
type DailyCountRecord = { readonly day: string; readonly count: number };
type DailyCountState = DailyCountRecord | 'pending-recovery';

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function lifetimeCountKey(goodsId: number): PersistKey<number> {
    return {
        id: 'shop.count.life/' + goodsId,
        version: 1,
        defaultValue: () => 0,
        validate: isNonNegInt,
    };
}

function dailyCountKey(goodsId: number): PersistKey<DailyCountRecord> {
    return {
        id: 'shop.count.daily/' + goodsId,
        version: 1,
        defaultValue: () => ({ day: '', count: 0 }),
        validate: (raw): raw is DailyCountRecord =>
            raw != null &&
            typeof raw === 'object' &&
            typeof (raw as DailyCountRecord).day === 'string' &&
            isNonNegInt((raw as DailyCountRecord).count),
    };
}

function findLimitRule(goods: ShopItem): RuleLimit | undefined {
    return goods.rules.find((r): r is RuleLimit => r instanceof RuleLimit);
}

function findFirstBonusRule(goods: ShopItem): RuleFirstBonus | undefined {
    return goods.rules.find((r): r is RuleFirstBonus => r instanceof RuleFirstBonus);
}

function findUnlockRule(goods: ShopItem): RuleUnlockAfter | undefined {
    return goods.rules.find((r): r is RuleUnlockAfter => r instanceof RuleUnlockAfter);
}

function isDailySingleFree(goods: ShopItem): boolean {
    if (!(goods.payment instanceof PayFree)) return false;
    const limit = findLimitRule(goods);
    return limit?.cycle === LimitCycle.DAILY && limit.maxCount === 1;
}

/** 为每日单次免费商品生成确定性收据订单号，供测试与核单对齐。 */
export function dailyFreeOrderId(goodsId: number, dayKey: string): string {
    return `shop.free:${goodsId}:${dayKey}`;
}

/**
 * 大厅账户与数据驱动商店引擎。
 * 根据 Luban `TbShopItems` 中的多态 `ShopPayment` 与 `ShopRule` 统一处理免费补给、
 * 多币种兑换、首购倍率翻倍、每日/终身限购与前置商品解锁，所有经济变更走收据账本原子提交。
 */
export class AccountStore {
    /** 与战斗共用的钱包账本。 */
    readonly wallet: WalletLedger;
    /** 可订阅的金币余额。 */
    readonly gold: ReadonlySignal<number>;
    /** 可订阅的钻石余额。 */
    readonly diamonds: ReadonlySignal<number>;

    private static readonly lifeStore = new WeakMap<TransactionalPersistStore, Map<number, Signal<CountState>>>();
    private static readonly dailyStore = new WeakMap<TransactionalPersistStore, Map<number, Signal<DailyCountState>>>();

    private readonly lifeSignals: Map<number, Signal<CountState>>;
    private readonly dailySignals: Map<number, Signal<DailyCountState>>;
    private readonly freeReceiptCache = new Map<string, ReadonlySignal<boolean | 'pending-recovery'>>();

    /** 传入钱包或事务存档。currentDayKey 决定每日限购与每日补给的重置日期。 */
    constructor(
        wallet: WalletLedger | TransactionalPersistStore,
        private readonly currentDayKey: () => string = () => new Date().toISOString().slice(0, 10),
    ) {
        this.wallet = wallet instanceof WalletLedger ? wallet : new WalletLedger(wallet);
        this.gold = this.wallet.gold;
        this.diamonds = this.wallet.diamonds;
        const journal = this.wallet.journal;
        this.lifeSignals = AccountStore.lifeStore.get(journal) ?? new Map();
        AccountStore.lifeStore.set(journal, this.lifeSignals);
        this.dailySignals = AccountStore.dailyStore.get(journal) ?? new Map();
        AccountStore.dailyStore.set(journal, this.dailySignals);
    }

    /** 预留一个跨重启唯一的操作编号，开新局或发起新付费订单时调用。 */
    reserveActionId(): number {
        return this.wallet.reserveActionId();
    }

    /** 按局号尝试发放金币，首次实际发放返回 true。 */
    settleBattleReward(runId: number, earnedGold: number): boolean {
        return this.wallet.settleBattleReward(runId, earnedGold);
    }

    private readLifeRaw(goodsId: number): CountState {
        const res = this.wallet.journal.read(lifetimeCountKey(goodsId));
        return 'value' in res ? res.value : 'pending-recovery';
    }

    private readDailyRaw(goodsId: number): DailyCountState {
        const res = this.wallet.journal.read(dailyCountKey(goodsId));
        return 'value' in res ? res.value : 'pending-recovery';
    }

    private lifeSignal(goodsId: number): Signal<CountState> {
        let sig = this.lifeSignals.get(goodsId);
        if (!sig) {
            sig = signal(untracked(() => this.readLifeRaw(goodsId)));
            this.lifeSignals.set(goodsId, sig);
        }
        return sig;
    }

    private dailySignal(goodsId: number): Signal<DailyCountState> {
        let sig = this.dailySignals.get(goodsId);
        if (!sig) {
            sig = signal(untracked(() => this.readDailyRaw(goodsId)));
            this.dailySignals.set(goodsId, sig);
        }
        return sig;
    }

    private readDailyFreeReceipt(orderId: string, observe: boolean): boolean | 'pending-recovery' {
        try {
            const receipts = this.wallet.receipts;
            return !!(observe ? receipts.observeReceipt(orderId) : receipts.getReceipt(orderId));
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS') {
                return 'pending-recovery';
            }
            throw error;
        }
    }

    private observeDailyFreeClaimed(goodsId: number, dayKey: string): boolean | 'pending-recovery' {
        const orderId = dailyFreeOrderId(goodsId, dayKey);
        let sig = this.freeReceiptCache.get(orderId);
        if (!sig) {
            sig = computed(() => this.readDailyFreeReceipt(orderId, true));
            this.freeReceiptCache.set(orderId, sig);
        }
        return sig();
    }

    private balanceOf(currency: CurrencyId): number {
        return currency === CurrencyId.DIAMOND ? this.diamonds() : this.gold();
    }

    /** 响应式评估单个商品的当前资格、实发奖励与限购进度。 */
    inspectGoods(goods: ShopItem): GoodsInspection {
        const today = this.currentDayKey();
        const limitRule = findLimitRule(goods);
        const bonusRule = findFirstBonusRule(goods);
        const unlockRule = findUnlockRule(goods);
        const baseReward: CurrencyAmountSnapshot = { currency: goods.reward.currency, amount: goods.reward.amount };
        const build = (
            status: GoodsInspection['status'],
            overrides: Partial<Omit<GoodsInspection, 'status'>> = {},
        ): GoodsInspection => ({
            status,
            effectiveReward: overrides.effectiveReward ?? baseReward,
            bonusMultiplier: overrides.bonusMultiplier ?? 1,
            isFirstBonusActive: overrides.isFirstBonusActive ?? false,
            limit: overrides.limit ?? null,
            lockedByGoodsId: overrides.lockedByGoodsId ?? null,
            missingCurrency: overrides.missingCurrency ?? null,
        });

        // 1. 每日单次免费补给通过收据信号判断，避免无关钱包变化触发额外读盘
        if (isDailySingleFree(goods)) {
            const claimed = this.observeDailyFreeClaimed(goods.id, today);
            if (claimed === 'pending-recovery') {
                return build('pending-recovery', { limit: { cycle: LimitCycle.DAILY, used: 0, max: 1 } });
            }
            return build(claimed ? 'sold-out' : 'available', {
                limit: { cycle: LimitCycle.DAILY, used: claimed ? 1 : 0, max: 1 },
            });
        }

        const emptyLimit = limitRule ? { cycle: limitRule.cycle, used: 0, max: limitRule.maxCount } : null;

        // 2. 前置商品解锁检查
        let lockedByGoodsId: number | null = null;
        if (unlockRule) {
            const prevCount = this.lifeSignal(unlockRule.prevGoodsId)();
            if (prevCount === 'pending-recovery') {
                return build('pending-recovery', { limit: emptyLimit, lockedByGoodsId: unlockRule.prevGoodsId });
            }
            if (prevCount < 1) lockedByGoodsId = unlockRule.prevGoodsId;
        }

        // 3. 终身次数（驱动首购倍率与终身限购）
        const needsLifeCount = Boolean(bonusRule || limitRule?.cycle === LimitCycle.LIFETIME);
        const lifeCount = needsLifeCount ? this.lifeSignal(goods.id)() : 0;
        if (lifeCount === 'pending-recovery') {
            return build('pending-recovery', { limit: emptyLimit, lockedByGoodsId });
        }

        // 4. 限购进度
        let limit: GoodsInspection['limit'] = null;
        if (limitRule?.cycle === LimitCycle.LIFETIME) {
            limit = { cycle: LimitCycle.LIFETIME, used: lifeCount, max: limitRule.maxCount };
        } else if (limitRule?.cycle === LimitCycle.DAILY) {
            const dailyState = this.dailySignal(goods.id)();
            if (dailyState === 'pending-recovery') {
                return build('pending-recovery', { limit: emptyLimit, lockedByGoodsId });
            }
            limit = {
                cycle: LimitCycle.DAILY,
                used: dailyState.day === today ? dailyState.count : 0,
                max: limitRule.maxCount,
            };
        }

        const bonusMultiplier = bonusRule && lifeCount === 0 && bonusRule.multiplier > 1 ? bonusRule.multiplier : 1;
        const effectiveReward: CurrencyAmountSnapshot = {
            currency: goods.reward.currency,
            amount: goods.reward.amount * bonusMultiplier,
        };
        const common = { effectiveReward, bonusMultiplier, isFirstBonusActive: bonusMultiplier > 1, limit };

        // 5. 优先级：未解锁 → 已售罄 → 余额不足 → 可购
        if (lockedByGoodsId !== null) return build('locked', { ...common, lockedByGoodsId });
        if (limit && limit.used >= limit.max) return build('sold-out', common);
        if (goods.payment instanceof PayCurrency) {
            const balance = this.balanceOf(goods.payment.currency);
            if (balance < goods.payment.amount) {
                return build('insufficient-currency', {
                    ...common,
                    missingCurrency: { currency: goods.payment.currency, shortfall: goods.payment.amount - balance },
                });
            }
        }
        return build('available', common);
    }

    /** 检查商品表中是否存在当前可领取的免费商品，用于数据驱动大厅红点。 */
    hasClaimableFreeGoods(shopTable: TbShopItems): boolean {
        return shopTable
            .getDataList()
            .some((goods) => goods.payment instanceof PayFree && this.inspectGoods(goods).status === 'available');
    }

    /** 原子执行任意商品的领取或兑换；付费单重试同一 orderId 会沿用原报价并保证幂等。 */
    purchase(goods: ShopItem, orderSeq?: number): PurchaseOutcome {
        if (isDailySingleFree(goods)) {
            return this.claimDailyFreeGoods(goods);
        }
        const seq = orderSeq ?? this.reserveActionId();
        return this.purchaseOrderGoods(goods, seq);
    }

    private claimDailyFreeGoods(goods: ShopItem): PurchaseOutcome {
        forgeInvariant(
            isNonNegInt(goods.reward.amount) && goods.reward.amount > 0,
            'SHOP_REWARD_INVALID',
            'Invalid free reward',
        );
        const today = this.currentDayKey();
        const orderId = dailyFreeOrderId(goods.id, today);
        const reward: CurrencyAmountSnapshot = { currency: goods.reward.currency, amount: goods.reward.amount };
        const { journal, receipts } = this.wallet;
        return journal.transaction(() => {
            const previous = this.readDailyFreeReceipt(orderId, false);
            if (previous === 'pending-recovery') return { status: 'pending-recovery' };
            if (previous === true) return { status: 'limit-reached', cycle: LimitCycle.DAILY };
            journal.commitReceipt(receipts, {
                orderId,
                channel: 'shop.free',
                productId: String(goods.id),
                payload: { today, reward },
                applyState: (state) => creditCurrency(state, reward.currency, reward.amount),
            });
            return { status: 'purchased', reward };
        });
    }

    private purchaseOrderGoods(goods: ShopItem, orderSeq: number): PurchaseOutcome {
        const { receipts, journal } = this.wallet;
        const orderId = 'shop.order:' + orderSeq;
        const productId = String(goods.id);
        const limitRule = findLimitRule(goods);
        const bonusRule = findFirstBonusRule(goods);
        const unlockRule = findUnlockRule(goods);
        const lifeKey = lifetimeCountKey(goods.id);
        const lifeSig = this.lifeSignal(goods.id);
        const dailyKey = dailyCountKey(goods.id);
        const dailySig = limitRule?.cycle === LimitCycle.DAILY ? this.dailySignal(goods.id) : undefined;
        const today = this.currentDayKey();

        try {
            return journal.transaction(() => {
                let existing: ReceiptRecord<ShopOrderQuote> | undefined;
                try {
                    existing = receipts.getReceipt<ShopOrderQuote>(orderId);
                } catch (error) {
                    if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_LEGACY_AMBIGUOUS') {
                        return { status: 'pending-recovery' };
                    }
                    throw error;
                }
                forgeInvariant(
                    !existing || (existing.productId === productId && existing.channel === 'shop.order'),
                    'FORGE_RECEIPT_CONFLICT',
                    'Order belongs to another product',
                );
                if (existing?.status === 'committed') {
                    // 受损的终身计数槽可通过已提交收据自我修复，避免二次首购翻倍
                    if (typeof existing.payload.firstBonusApplied === 'boolean') {
                        const marker = journal.read(lifeKey);
                        if (marker.status !== 'incompatible' && (!('value' in marker) || marker.value < 1)) {
                            journal.set(lifeKey, 1);
                            lifeSig.set(1);
                        }
                    }
                    return { status: 'already-purchased', reward: existing.payload.reward };
                }

                // 前置解锁校验
                if (unlockRule) {
                    const prevState = this.readLifeRaw(unlockRule.prevGoodsId);
                    if (prevState === 'pending-recovery') {
                        this.lifeSignal(unlockRule.prevGoodsId).set(prevState);
                        return { status: 'pending-recovery' };
                    }
                    if (prevState < 1) return { status: 'locked', requiredGoodsId: unlockRule.prevGoodsId };
                }

                // 自身计数校验（含坏槽隔离）
                const lifeCount = this.readLifeRaw(goods.id);
                if (lifeCount === 'pending-recovery') {
                    lifeSig.set(lifeCount);
                    return { status: 'pending-recovery' };
                }
                let dailyUsed = 0;
                if (limitRule?.cycle === LimitCycle.DAILY) {
                    const dailyState = this.readDailyRaw(goods.id);
                    if (dailyState === 'pending-recovery') {
                        dailySig?.set(dailyState);
                        return { status: 'pending-recovery' };
                    }
                    dailyUsed = dailyState.day === today ? dailyState.count : 0;
                    if (dailyUsed >= limitRule.maxCount) {
                        return { status: 'limit-reached', cycle: LimitCycle.DAILY };
                    }
                } else if (limitRule?.cycle === LimitCycle.LIFETIME && lifeCount >= limitRule.maxCount) {
                    return { status: 'limit-reached', cycle: LimitCycle.LIFETIME };
                }

                // 生成或沿用订单报价
                const payment: CurrencyAmountSnapshot =
                    goods.payment instanceof PayCurrency
                        ? { currency: goods.payment.currency, amount: goods.payment.amount }
                        : { currency: CurrencyId.GOLD, amount: 0 };
                const multiplier = bonusRule && lifeCount === 0 && bonusRule.multiplier > 1 ? bonusRule.multiplier : 1;
                const quote: ShopOrderQuote = existing?.payload ?? {
                    payment,
                    reward: { currency: goods.reward.currency, amount: goods.reward.amount * multiplier },
                    firstBonusApplied: multiplier > 1,
                };
                forgeInvariant(
                    isNonNegInt(quote.payment.amount) && isNonNegInt(quote.reward.amount),
                    'SHOP_PRICE_INVALID',
                    'Invalid shop quote',
                );

                journal.commitReceipt(receipts, {
                    orderId,
                    channel: 'shop.order',
                    productId,
                    payload: quote,
                    applyState: (state: WalletLedgerState) => {
                        const afterDebit =
                            quote.payment.amount > 0
                                ? debitCurrency(state, quote.payment.currency, quote.payment.amount)
                                : state;
                        if (!afterDebit) {
                            const shortfall = quote.payment.amount - readCurrencyBalance(state, quote.payment.currency);
                            throw new ForgeError('SHOP_INSUFFICIENT_CURRENCY', 'Insufficient currency', {
                                currency: quote.payment.currency,
                                shortfall,
                            });
                        }
                        return creditCurrency(afterDebit, quote.reward.currency, quote.reward.amount);
                    },
                });

                const nextLife = lifeCount + 1;
                journal.set(lifeKey, nextLife);
                lifeSig.set(nextLife);
                if (limitRule?.cycle === LimitCycle.DAILY) {
                    const nextDaily: DailyCountRecord = { day: today, count: dailyUsed + 1 };
                    journal.set(dailyKey, nextDaily);
                    dailySig?.set(nextDaily);
                }
                return { status: 'purchased', reward: quote.reward };
            });
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'SHOP_INSUFFICIENT_CURRENCY') {
                const details = error.details as { currency?: CurrencyId; shortfall?: number } | undefined;
                return {
                    status: 'insufficient-currency',
                    currency: details?.currency ?? CurrencyId.GOLD,
                    shortfall: details?.shortfall ?? 1,
                };
            }
            throw error;
        }
    }
}
