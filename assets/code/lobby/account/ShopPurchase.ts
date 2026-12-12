import { ForgeError } from '@forge/core';
import { planExchange } from '../../../forge/kits/economy/index.ts';
import { type WalletLedgerState, readCurrencyBalance } from '@code/shared/wallet/WalletLedger';
import {
    CurrencyId,
    LimitCycle,
    PayCurrency,
    PayFree,
    RuleFirstBonus,
    RuleLimit,
    RuleUnlockAfter,
    type ShopItem,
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
    readonly firstBonusApplied: boolean;
}

/** 商品当前的可购资格与展示元数据（完全由配表规则与持久化记录派生）。 */
export interface GoodsInspection {
    readonly status:
        | 'available'
        | 'insufficient-currency'
        | 'locked'
        | 'sold-out'
        | 'pending-recovery'
        | 'invalid-offer'
        | 'balance-full';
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
    | { readonly status: 'pending-recovery' | 'cancelled' | 'invalid-offer' | 'balance-full' };

/** 持久化的次数不可读时，商品等待核对。 */
export type CountState = number | 'pending-recovery';

/** 用原报价计算兑换，预期内的金额或容量问题只影响该商品。 */
export function settleQuote(wallet: WalletLedgerState, quote: ShopOrderQuote) {
    if (quote.reward.amount <= 0) return { status: 'invalid-offer' } as const;
    try {
        const exchange = planExchange<CurrencyId>(
            (currency) => readCurrencyBalance(wallet, currency),
            [quote.payment],
            [quote.reward],
        );
        if (!exchange.ok) {
            return {
                status: 'insufficient-currency',
                currency: exchange.currency,
                shortfall: exchange.shortfall,
            } as const;
        }
        const nextWallet = { ...wallet };
        for (const { currency, after } of exchange.changes) {
            if (currency === CurrencyId.DIAMOND) nextWallet.diamonds = after;
            else nextWallet.gold = after;
        }
        return { status: 'available', nextWallet } as const;
    } catch (error) {
        if (error instanceof ForgeError) {
            if (error.code === 'FORGE_EXCHANGE_OVERFLOW') return { status: 'balance-full' } as const;
            if (error.code === 'FORGE_EXCHANGE_AMOUNT') return { status: 'invalid-offer' } as const;
        }
        throw error;
    }
}

interface PurchaseFacts {
    readonly life: CountState;
    readonly daily: CountState;
    readonly previous?: CountState;
    readonly wallet: WalletLedgerState;
    readonly reservedQuote?: ShopOrderQuote;
}

type PurchaseDenial = Exclude<PurchaseOutcome, { status: 'purchased' | 'already-purchased' }>;
type PurchaseDecision = { readonly inspection: GoodsInspection } & (
    | { readonly denied: PurchaseDenial }
    | {
          readonly denied: null;
          readonly quote: ShopOrderQuote;
          readonly nextWallet: WalletLedgerState;
          readonly nextLife: number;
          readonly nextDaily: number;
      }
);

/** 解析一件商品的限购、倍率与解锁规则。 */
export function rulesFor(goods: ShopItem) {
    const limit = goods.rules.find((r): r is RuleLimit => r instanceof RuleLimit);
    const bonus = goods.rules.find((r): r is RuleFirstBonus => r instanceof RuleFirstBonus);
    const unlock = goods.rules.find((r): r is RuleUnlockAfter => r instanceof RuleUnlockAfter);
    const dailyFree = goods.payment instanceof PayFree && limit?.cycle === LimitCycle.DAILY && limit.maxCount === 1;
    return { limit, bonus, unlock, dailyFree };
}

/** 同一组配表与事实只产生一个决策。只读快照，不触碰信号、时钟或存档。 */
export function evaluatePurchase(
    goods: ShopItem,
    rules: ReturnType<typeof rulesFor>,
    facts: PurchaseFacts,
): PurchaseDecision {
    const { life, daily, previous, wallet, reservedQuote } = facts;
    const pending = life === 'pending-recovery' || daily === 'pending-recovery' || previous === 'pending-recovery';
    const multiplier = !pending && life === 0 && rules.bonus ? Math.max(1, rules.bonus.multiplier) : 1;
    const quote = reservedQuote ?? {
        payment:
            goods.payment instanceof PayCurrency
                ? { currency: goods.payment.currency, amount: goods.payment.amount }
                : { currency: CurrencyId.GOLD, amount: 0 },
        reward: { currency: goods.reward.currency, amount: goods.reward.amount * multiplier },
        firstBonusApplied: multiplier > 1,
    };
    const lockedByGoodsId = rules.unlock && previous === 0 ? rules.unlock.prevGoodsId : null;
    const limit = rules.limit
        ? {
              cycle: rules.limit.cycle,
              used: pending ? 0 : rules.limit.cycle === LimitCycle.LIFETIME ? life : daily,
              max: rules.limit.maxCount,
          }
        : null;
    const presentation = {
        effectiveReward: quote.reward,
        bonusMultiplier: multiplier,
        isFirstBonusActive: quote.firstBonusApplied,
        lockedByGoodsId,
        limit,
        missingCurrency: null,
    };
    // 不改写待处理订单的原始报价。若其他订单已使用首购，暂缓这笔挂单，交给核单流程。
    if (pending || (reservedQuote?.firstBonusApplied && life !== 0)) {
        return { inspection: { ...presentation, status: 'pending-recovery' }, denied: { status: 'pending-recovery' } };
    }
    if (lockedByGoodsId !== null) {
        return {
            inspection: { ...presentation, status: 'locked' },
            denied: { status: 'locked', requiredGoodsId: lockedByGoodsId },
        };
    }
    if (limit && limit.used >= limit.max) {
        return {
            inspection: { ...presentation, status: 'sold-out' },
            denied: { status: 'limit-reached', cycle: limit.cycle },
        };
    }

    const settlement = settleQuote(wallet, quote);
    if (settlement.status !== 'available') {
        const missingCurrency =
            settlement.status === 'insufficient-currency'
                ? { currency: settlement.currency, shortfall: settlement.shortfall }
                : null;
        return {
            inspection: { ...presentation, status: settlement.status, missingCurrency },
            denied: settlement,
        };
    }
    return {
        inspection: { ...presentation, status: 'available' },
        denied: null,
        quote,
        nextWallet: settlement.nextWallet,
        nextLife: life + 1,
        nextDaily: daily + 1,
    };
}
