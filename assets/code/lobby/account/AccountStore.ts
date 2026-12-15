import type { PersistKey, ReadonlySignal, ReceiptDeliveryEvidence, ReceiptRecord, Signal } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant, signal, untracked } from '@forge/core';
import { WalletLedger } from '@code/shared/wallet/WalletLedger';
import {
    CurrencyId,
    LimitCycle,
    PayCurrency,
    PayFree,
    type ShopItem,
    type TbShopItems,
} from '@code/shared/contracts/cfg/schema';
import {
    evaluatePurchase,
    rulesFor,
    settleQuote,
    type CountState,
    type GoodsInspection,
    type PurchaseOutcome,
    type ShopOrderQuote,
} from './ShopPurchase.ts';

export type { CurrencyAmountSnapshot, GoodsInspection, PurchaseOutcome, ShopOrderQuote } from './ShopPurchase';

// 首次免费领取的收据损坏时，跨日保留核对入口，防止另一天再次按首购报价。
type LifeRecord = number | { readonly pendingDay: string };
type LifeState = LifeRecord | 'pending-recovery';
type DailyCountRecord = { readonly day: string; readonly count: number };
type DailyHistory = { readonly days: readonly DailyCountRecord[]; readonly archivedThrough?: string };
type DailyCountState = DailyHistory | 'pending-recovery';
const DAILY_HISTORY_SIZE = 31;

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function lifetimeCountKey(goodsId: number): PersistKey<LifeRecord> {
    return {
        id: 'shop.count.life/' + goodsId,
        readMode: 'newest',
        version: 1,
        defaultValue: () => 0,
        validate: (v): v is LifeRecord =>
            isNonNegInt(v) ||
            (v != null && typeof v === 'object' && 'pendingDay' in v && typeof v.pendingDay === 'string'),
    };
}

function validDailyHistory(raw: unknown): raw is DailyHistory {
    const history = raw as DailyHistory | null;
    if (!Array.isArray(history?.days) || history.days.length > DAILY_HISTORY_SIZE) return false;
    const cutoff = history.archivedThrough;
    if (cutoff !== undefined && typeof cutoff !== 'string') return false;
    return history.days.every(
        (row, index, days) =>
            typeof row?.day === 'string' &&
            isNonNegInt(row.count) &&
            (index === 0 || row.day < days[index - 1].day) &&
            (cutoff === undefined || row.day > cutoff),
    );
}

function dailyCountKey(goodsId: number): PersistKey<DailyHistory> {
    return {
        id: 'shop.count.daily/' + goodsId,
        version: 2,
        readMode: 'newest',
        defaultValue: () => ({ days: [] }),
        migrations: { 1: (row) => ({ days: [row] }) },
        validate: validDailyHistory,
    };
}

function todayCount(record: DailyCountState, today: string, claimed: CountState): CountState {
    if (record === 'pending-recovery' || claimed === 'pending-recovery') return 'pending-recovery';
    if (record.archivedThrough !== undefined && today <= record.archivedThrough) return 'pending-recovery';
    return Math.max(record.days.find((row) => row.day === today)?.count ?? 0, claimed);
}

function dailyClaimCount(receipt: ReceiptRecord | undefined): CountState {
    if (!receipt) return 0;
    return receipt.status === 'committed' ? 1 : 'pending-recovery';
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

    private static readonly lifeStore = new WeakMap<TransactionalPersistStore, Map<number, Signal<LifeState>>>();
    private static readonly dailyStore = new WeakMap<TransactionalPersistStore, Map<number, Signal<DailyCountState>>>();

    private readonly lifeSignals: Map<number, Signal<LifeState>>;
    private readonly dailySignals: Map<number, Signal<DailyCountState>>;
    private readonly freeReceiptCache = new Map<number, { orderId: string; count: ReadonlySignal<CountState> }>();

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

    private readLifeRaw(goodsId: number): LifeState {
        const res = this.wallet.journal.read(lifetimeCountKey(goodsId));
        return 'value' in res ? res.value : 'pending-recovery';
    }

    private readDailyRaw(goodsId: number): DailyCountState {
        const res = this.wallet.journal.read(dailyCountKey(goodsId));
        return 'value' in res ? res.value : 'pending-recovery';
    }

    private lifeSignal(goodsId: number): Signal<LifeState> {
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
            sig = signal(
                untracked(() => this.readDailyRaw(goodsId)),
                {
                    equals: (a, b) =>
                        a === b ||
                        (a !== 'pending-recovery' &&
                            b !== 'pending-recovery' &&
                            a.archivedThrough === b.archivedThrough &&
                            a.days.length === b.days.length &&
                            a.days.every((row, i) => row.day === b.days[i].day && row.count === b.days[i].count)),
                },
            );
            this.dailySignals.set(goodsId, sig);
        }
        return sig;
    }

    private readDailyFreeReceipt(orderId: string): CountState {
        try {
            return dailyClaimCount(this.wallet.receipts.observeReceipt(orderId));
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN') {
                return 'pending-recovery';
            }
            throw error;
        }
    }

    private observeDailyFreeClaimed(goodsId: number, dayKey: string): CountState {
        const orderId = dailyFreeOrderId(goodsId, dayKey);
        let entry = this.freeReceiptCache.get(goodsId);
        if (entry?.orderId !== orderId) {
            entry = { orderId, count: computed(() => this.readDailyFreeReceipt(orderId)) };
            this.freeReceiptCache.set(goodsId, entry);
        }
        return entry.count();
    }

    private lifeCount(goodsId: number, state: LifeState): CountState {
        if (typeof state !== 'object') return state;
        return this.readDailyFreeReceipt(dailyFreeOrderId(goodsId, state.pendingDay)) || 'pending-recovery';
    }

    private setLife(goodsId: number, life: LifeRecord): void {
        const marker = this.lifeSignal(goodsId);
        this.wallet.journal.set(lifetimeCountKey(goodsId), life);
        marker.set(life);
    }

    private setDaily(goodsId: number, prior: DailyHistory, day: string, count: number): void {
        const marker = this.dailySignal(goodsId);
        // 游戏日键按日期字典序排列。只淘汰最早的记录，回校到已淘汰日期时交由核对流程处理。
        const days = prior.days.filter((row) => row.day !== day);
        const index = days.findIndex((row) => row.day < day);
        days.splice(index < 0 ? days.length : index, 0, { day, count });
        const archivedThrough = days.length > DAILY_HISTORY_SIZE ? days.pop()!.day : prior.archivedThrough;
        const record = { days, archivedThrough };
        this.wallet.journal.set(dailyCountKey(goodsId), record);
        marker.set(record);
    }

    /** 同时观察付款能力和奖励币种的可用容量。 */
    inspectGoods(goods: ShopItem): GoodsInspection {
        const rules = rulesFor(goods);
        let daily: CountState = 0;
        if (rules.limit?.cycle === LimitCycle.DAILY) {
            const day = this.currentDayKey();
            const claimed = goods.payment instanceof PayFree ? this.observeDailyFreeClaimed(goods.id, day) : 0;
            daily = todayCount(this.dailySignal(goods.id)(), day, claimed);
        }
        const previousId = rules.unlock?.prevGoodsId;
        const payment = goods.payment instanceof PayCurrency ? goods.payment.currency : undefined;
        const reward = goods.reward.currency;
        const { inspection } = evaluatePurchase(goods, rules, {
            life: this.lifeCount(goods.id, this.lifeSignal(goods.id)()),
            previous: previousId === undefined ? undefined : this.lifeCount(previousId, this.lifeSignal(previousId)()),
            daily,
            wallet: {
                gold: payment === CurrencyId.GOLD || reward === CurrencyId.GOLD ? this.gold() : 0,
                diamonds: payment === CurrencyId.DIAMOND || reward === CurrencyId.DIAMOND ? this.diamonds() : 0,
            },
        });
        return inspection;
    }

    /** 检查商品表中是否存在当前可领取的免费商品，用于数据驱动大厅红点。 */
    hasClaimableFreeGoods(shopTable: TbShopItems): boolean {
        return shopTable
            .getDataList()
            .some((goods) => goods.payment instanceof PayFree && this.inspectGoods(goods).status === 'available');
    }

    /** 用原始免费报价与独立到账证据核对指定日期的固定订单。补发、修复标记和通知在同一事务完成。 */
    reconcileDailyFree(
        goodsId: number,
        day: string,
        quote: ShopOrderQuote,
        evidence: ReceiptDeliveryEvidence,
    ): PurchaseOutcome {
        const { receipts, journal } = this.wallet;
        const orderId = dailyFreeOrderId(goodsId, day);
        forgeInvariant(quote.payment.amount === 0, 'SHOP_PRICE_INVALID', 'A free claim cannot debit the wallet');
        return journal.transaction(() => {
            const life = this.readLifeRaw(goodsId);
            const daily = this.readDailyRaw(goodsId);
            if (
                life === 'pending-recovery' ||
                daily === 'pending-recovery' ||
                (typeof life === 'object' && life.pendingDay !== day)
            ) {
                return { status: 'pending-recovery' };
            }
            const count = typeof life === 'number' ? life : 0;
            const result = receipts.reconcileOrder(
                {
                    orderId,
                    channel: 'shop.free',
                    productId: String(goodsId),
                    payload: quote,
                    applyState: (state) => {
                        forgeInvariant(
                            !quote.firstBonusApplied || count === 0,
                            'FORGE_RECEIPT_CONFLICT',
                            'First bonus already consumed',
                        );
                        const settlement = settleQuote(state, quote);
                        forgeInvariant(
                            settlement.status === 'available',
                            'SHOP_PRICE_INVALID',
                            'Cannot deliver daily reward',
                        );
                        return settlement.nextWallet;
                    },
                },
                evidence,
            );
            const granted = result.status === 'committed' && evidence.delivery === 'not-granted';
            if (granted || count === 0) this.setLife(goodsId, count + 1);
            if (todayCount(daily, day, 0) === 0) {
                this.setDaily(goodsId, daily, day, 1);
            }
            return { status: granted ? 'purchased' : 'already-purchased', reward: quote.reward };
        });
    }

    /** 同一事务内分配操作编号、扣款、发奖并更新限购。重试时传回原先预留的编号。 */
    purchase(goods: ShopItem, orderSeq?: number): PurchaseOutcome {
        const { receipts, journal } = this.wallet;
        const productId = String(goods.id);
        const rules = rulesFor(goods);
        const { limit, dailyFree, unlock } = rules;
        const channel = dailyFree ? 'shop.free' : 'shop.order';
        const today = limit?.cycle === LimitCycle.DAILY ? this.currentDayKey() : '';
        const fixedId = dailyFree
            ? dailyFreeOrderId(goods.id, today)
            : orderSeq === undefined
              ? undefined
              : channel + ':' + orderSeq;

        const lifeSig = this.lifeSignal(goods.id);
        const dailySig = limit?.cycle === LimitCycle.DAILY ? this.dailySignal(goods.id) : undefined;

        return journal.transaction(() => {
            let existing: ReceiptRecord<ShopOrderQuote> | undefined;
            try {
                if (fixedId) existing = receipts.getReceipt<ShopOrderQuote>(fixedId);
            } catch (error) {
                if (error instanceof ForgeError && error.code === 'FORGE_RECEIPT_UNCERTAIN') {
                    if (dailyFree && this.readLifeRaw(goods.id) === 0) this.setLife(goods.id, { pendingDay: today });
                    return { status: 'pending-recovery' };
                }
                throw error;
            }
            forgeInvariant(
                !existing || (existing.productId === productId && existing.channel === channel),
                'FORGE_RECEIPT_CONFLICT',
                'Order belongs to another product',
            );

            if (existing?.status === 'cancelled') return { status: 'cancelled' };
            if (existing?.status === 'committed') {
                // 一张收据能证明至少购买一次，不能据此重建多次终身限购的剩余次数。
                const multiLimit = limit?.cycle === LimitCycle.LIFETIME && limit.maxCount > 1;
                if (!multiLimit) {
                    const marker = journal.read(lifetimeCountKey(goods.id));
                    if (marker.status !== 'incompatible' && (!('value' in marker) || marker.value === 0)) {
                        this.setLife(goods.id, 1);
                    }
                }
                if (!dailyFree) return { status: 'already-purchased', reward: existing.payload.reward };
            }

            const life = this.readLifeRaw(goods.id);
            lifeSig.set(life);
            const previous = unlock && this.readLifeRaw(unlock.prevGoodsId);
            if (unlock && previous !== undefined) this.lifeSignal(unlock.prevGoodsId).set(previous);
            let daily: CountState = 0;
            const record = dailySig && this.readDailyRaw(goods.id);
            if (dailySig && record) {
                dailySig.set(record);
                // 变更免费额度时，单次固定收据和多次订单共用同一份当日计数。
                const claimed = dailyFree
                    ? dailyClaimCount(existing)
                    : goods.payment instanceof PayFree
                      ? this.readDailyFreeReceipt(dailyFreeOrderId(goods.id, today))
                      : 0;
                daily = todayCount(record, today, claimed);
            }
            const decision = evaluatePurchase(goods, rules, {
                life: this.lifeCount(goods.id, life),
                previous: unlock && previous !== undefined ? this.lifeCount(unlock.prevGoodsId, previous) : undefined,
                daily,
                wallet: receipts.getState(),
                reservedQuote: dailyFree ? undefined : existing?.payload,
            });
            if (decision.denied) return decision.denied;
            const { quote, nextWallet, nextLife, nextDaily } = decision;

            // 自动编号只在资格与余额都满足后分配，与收据共用一次 WAL 提交。
            const orderId = fixedId ?? this.wallet.reserveOrderId(channel + ':');
            if (!orderId) return { status: 'pending-recovery' };
            const outcome = journal.commitReceipt(
                receipts,
                {
                    orderId,
                    channel,
                    productId,
                    payload: quote,
                    applyState: () => nextWallet,
                },
                () => {
                    this.setLife(goods.id, nextLife);
                    if (record && record !== 'pending-recovery') this.setDaily(goods.id, record, today, nextDaily);
                },
            );
            return { status: outcome.status === 'committed' ? 'purchased' : 'already-purchased', reward: quote.reward };
        });
    }
}
