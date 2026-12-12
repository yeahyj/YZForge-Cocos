import { forgeInvariant } from '../../core/errors.ts';

/** 配表或报价的一项收支。数量用整数最小单位表示，方向由所属的 costs 或 rewards 列表决定。 */
export interface CurrencyAmount<C extends number | string> {
    readonly currency: C;
    readonly amount: number;
}

/** 按消耗项首次出现顺序报告首个不足的币种。 */
export interface Shortfall<C extends number | string> {
    readonly currency: C;
    readonly shortfall: number;
}

/** 只列出余额实际发生变化的币种，每个币种最多一项。 */
export interface BalanceChange<C extends number | string> {
    readonly currency: C;
    readonly before: number;
    readonly after: number;
}

/** 纯计算结果，可在收据事务中将成功计划写入新状态。 */
export type ExchangePlan<C extends number | string> =
    ({ readonly ok: false } & Shortfall<C>) | { readonly ok: true; readonly changes: readonly BalanceChange<C>[] };

function merge<C extends number | string>(lines: readonly CurrencyAmount<C>[]) {
    const totals = new Map<C, number>();
    for (const { currency, amount } of lines) {
        if (amount === 0) continue;
        const total = (totals.get(currency) ?? 0) + amount;
        forgeInvariant(
            Number.isSafeInteger(amount) && amount > 0 && Number.isSafeInteger(total),
            'FORGE_EXCHANGE_AMOUNT',
            'Currency amounts and totals must be nonnegative safe integers',
        );
        totals.set(currency, total);
    }
    return totals;
}

function checkCosts<C extends number | string>(
    readBalance: (currency: C) => number,
    totals: ReadonlyMap<C, number>,
    balances?: Map<C, number>,
): Shortfall<C> | undefined {
    for (const [currency, cost] of totals) {
        const balance = readBalance(currency);
        forgeInvariant(Number.isSafeInteger(balance) && balance >= 0, 'FORGE_EXCHANGE_BALANCE', 'Invalid balance');
        if (balance < cost) return { currency, shortfall: cost - balance };
        balances?.set(currency, balance);
    }
    return undefined;
}

/** 只读取有支出的余额，适合在 computed 中计算资格，不订阅仅作为奖励的币种。 */
export function firstShortfall<C extends number | string>(
    readBalance: (currency: C) => number,
    costs: readonly CurrencyAmount<C>[],
): Shortfall<C> | undefined {
    return checkCosts(readBalance, merge(costs));
}

/** 先合并同币种支出并检查原始余额，再计入奖励。同一币种仅读取一次，不允许用本次奖励抵扣门槛。 */
export function planExchange<C extends number | string>(
    readBalance: (currency: C) => number,
    costs: readonly CurrencyAmount<C>[],
    rewards: readonly CurrencyAmount<C>[],
): ExchangePlan<C> {
    const debits = merge(costs);
    const balances = new Map<C, number>();
    const missing = checkCosts(readBalance, debits, balances);
    if (missing) return { ok: false, ...missing };
    const credits = merge(rewards);
    for (const currency of credits.keys()) {
        if (balances.has(currency)) continue;
        const balance = readBalance(currency);
        forgeInvariant(Number.isSafeInteger(balance) && balance >= 0, 'FORGE_EXCHANGE_BALANCE', 'Invalid balance');
        balances.set(currency, balance);
    }
    const changes: BalanceChange<C>[] = [];
    for (const [currency, before] of balances) {
        const after = before - (debits.get(currency) ?? 0) + (credits.get(currency) ?? 0);
        forgeInvariant(Number.isSafeInteger(after), 'FORGE_EXCHANGE_OVERFLOW', 'Resulting balance is too large');
        if (after !== before) changes.push({ currency, before, after });
    }
    return { ok: true, changes };
}
