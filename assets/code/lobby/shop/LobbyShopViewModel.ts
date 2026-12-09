import type { ReadonlySignal } from '@forge/contracts';
import { computed, forgeInvariant } from '@forge/core';
import { formatCurrencyName } from '@code/shared/wallet/WalletLedger';
import {
    LimitCycle,
    PayCurrency,
    PayFree,
    ShopCardStyle,
    ShopShelf,
    type ShopItem,
    type TbShopItems,
} from '@code/shared/contracts/cfg/schema';
import type { AccountStore, GoodsInspection } from '../account/AccountStore';

/** 一次商店操作给界面的反馈。 */
export interface ShopActionFeedback {
    /** 本次实际发奖或兑换成功时为 true。 */
    readonly ok: boolean;
    /** 可直接显示给玩家的结果说明。 */
    readonly toast: string;
}

/** 按钮视觉色系，供 ShopGoodsCard 切换对应贴图样式。 */
export type ShopButtonTone = 'green' | 'gold' | 'blue' | 'disabled';

/** 单张商店卡片的纯展示模型（100% 由配表与账户状态派生，零引擎依赖）。 */
export interface ShopItemPresentation {
    readonly id: number;
    readonly shelf: ShopShelf;
    readonly cardStyle: ShopCardStyle;
    readonly iconKey: string;
    readonly title: string;
    readonly subtitle: string;
    readonly badgeText: string;
    readonly rewardText: string;
    readonly hintText: string;
    readonly actionLabel: string;
    readonly actionTone: ShopButtonTone;
    readonly interactable: boolean;
    readonly locked: boolean;
    readonly soldOut: boolean;
    readonly isFirstBonusActive: boolean;
    readonly status: GoodsInspection['status'];
}

function formatReward(currency: Parameters<typeof formatCurrencyName>[0], amount: number): string {
    return `+${amount} ${formatCurrencyName(currency)}`;
}

/** 将 Luban 商品配置表、多态规则与钱包余额转换为多样式卡片展示数据。 */
export class LobbyShopViewModel {
    /** 按配表 sort 排好序的全部上架商品。 */
    readonly items: readonly ShopItem[];
    /** 当前金币文本。 */
    readonly goldText: ReadonlySignal<string>;
    /** 当前钻石文本。 */
    readonly diamondsText: ReadonlySignal<string>;
    /** 钱包总览文字。 */
    readonly summaryText: ReadonlySignal<string>;

    private readonly itemSignals = new Map<number, ReadonlySignal<ShopItemPresentation>>();

    /** 传入账户与商店配置表，完全由表数据驱动所有商品的展示与购买。 */
    constructor(
        private readonly account: AccountStore,
        private readonly shopTable: TbShopItems,
    ) {
        this.items = [...shopTable.getDataList()].sort((a, b) => a.sort - b.sort || a.id - b.id);
        this.goldText = computed(() => String(this.account.gold()));
        this.diamondsText = computed(() => String(this.account.diamonds()));
        this.summaryText = computed(
            () => `当前余额 — 金币: ${this.account.gold()}  |  钻石: ${this.account.diamonds()}`,
        );

        for (const item of this.items) {
            this.itemSignals.set(
                item.id,
                computed(() => this.presentItem(item)),
            );
        }
    }

    /** 取得指定商品 ID 的响应式展示信号。 */
    itemView(goodsId: number): ReadonlySignal<ShopItemPresentation> {
        const sig = this.itemSignals.get(goodsId);
        forgeInvariant(sig, 'FORGE_CONFIG_NOT_FOUND', `Unknown shop goods id ${goodsId}`);
        return sig;
    }

    /** 检查当前商店是否仍有可领取的免费商品。 */
    hasClaimableFree(): boolean {
        return this.account.hasClaimableFreeGoods(this.shopTable);
    }

    /** 按商品 ID 触发领取或兑换，可选传入固定 orderId 用于订单重试。 */
    buy(goodsId: number, orderId?: number): ShopActionFeedback {
        const goods = this.shopTable.get(goodsId);
        forgeInvariant(goods, 'FORGE_CONFIG_NOT_FOUND', `Unknown shop goods id ${goodsId}`);
        const res = this.account.purchase(goods, orderId);
        switch (res.status) {
            case 'purchased': {
                const verb = goods.payment instanceof PayFree ? '领取成功' : '兑换成功';
                return {
                    ok: true,
                    toast: `${verb}！获得 ${formatReward(res.reward.currency, res.reward.amount)}`,
                };
            }
            case 'already-purchased':
                return { ok: false, toast: '这笔兑换已到账' };
            case 'pending-recovery':
                return { ok: false, toast: '这笔记录的到账状态待核对' };
            case 'locked': {
                const prevTitle = this.shopTable.get(res.requiredGoodsId)?.title ?? `商品 #${res.requiredGoodsId}`;
                return { ok: false, toast: `请先兑换「${prevTitle}」后再解锁` };
            }
            case 'limit-reached':
                return {
                    ok: false,
                    toast: res.cycle === LimitCycle.DAILY ? '今日限购次数已用完' : '该珍藏礼包已达终身限购上限',
                };
            case 'insufficient-currency': {
                const name = formatCurrencyName(res.currency);
                return {
                    ok: false,
                    toast:
                        res.currency === goods.reward.currency
                            ? `${name}不足，还差 ${res.shortfall} ${name}`
                            : `${name}不足（还差 ${res.shortfall}），先去果园收获或兑换吧`,
                };
            }
        }
    }

    private presentItem(item: ShopItem): ShopItemPresentation {
        const info = this.account.inspectGoods(item);
        const rewardText = formatReward(info.effectiveReward.currency, info.effectiveReward.amount);
        const isFree = item.payment instanceof PayFree;

        let badgeText = item.badge;
        if (info.isFirstBonusActive) {
            badgeText = `首购 ×${info.bonusMultiplier}`;
        } else if (item.badge === '首购双倍') {
            badgeText = '精选热卖';
        }

        let hintText = item.subtitle;
        if (info.status === 'pending-recovery') {
            hintText = '到账记录存在待核对归档，请核单后重试';
        } else if (info.lockedByGoodsId !== null) {
            const prevTitle = this.shopTable.get(info.lockedByGoodsId)?.title ?? `商品 #${info.lockedByGoodsId}`;
            hintText = `先兑换「${prevTitle}」即可解锁`;
        } else if (info.isFirstBonusActive) {
            hintText = `首次兑换双倍特惠（常规 ${formatReward(item.reward.currency, item.reward.amount)}）`;
        } else if (info.limit) {
            const remaining = Math.max(0, info.limit.max - info.limit.used);
            const scopeName = info.limit.cycle === LimitCycle.DAILY ? '今日' : '终身';
            hintText = remaining > 0 ? `${scopeName}剩余 ${remaining}/${info.limit.max} 次` : `${scopeName}次数已领完`;
        } else if (item.badge === '首购双倍') {
            hintText = '已享首购双倍 · 现按常规价不限次兑换';
        }

        let actionLabel: string;
        let actionTone: ShopButtonTone;
        let interactable: boolean;

        if (info.status === 'pending-recovery') {
            actionLabel = '查询到账状态';
            actionTone = 'disabled';
            interactable = isFree;
        } else if (info.status === 'locked') {
            actionLabel = '待解锁';
            actionTone = 'disabled';
            interactable = false;
        } else if (info.status === 'sold-out') {
            actionLabel = info.limit?.cycle === LimitCycle.DAILY ? (isFree ? '今日已领' : '今日售罄') : '已售罄';
            actionTone = 'disabled';
            interactable = false;
        } else if (isFree) {
            actionLabel = '免费领取';
            actionTone = 'green';
            interactable = true;
        } else if (item.payment instanceof PayCurrency) {
            actionLabel = `${item.payment.amount} ${formatCurrencyName(item.payment.currency)}`;
            actionTone =
                info.status === 'insufficient-currency'
                    ? 'disabled'
                    : item.cardStyle === ShopCardStyle.FEATURED_BANNER
                      ? 'gold'
                      : 'blue';
            interactable = info.status === 'available';
        } else {
            actionLabel = '立即兑换';
            actionTone = 'blue';
            interactable = info.status === 'available';
        }

        return {
            id: item.id,
            shelf: item.shelf,
            cardStyle: item.cardStyle,
            iconKey: item.iconKey,
            title: item.title,
            subtitle: item.subtitle,
            badgeText,
            rewardText,
            hintText,
            actionLabel,
            actionTone,
            interactable,
            locked: info.status === 'locked',
            soldOut: info.status === 'sold-out',
            isFirstBonusActive: info.isFirstBonusActive,
            status: info.status,
        };
    }
}
