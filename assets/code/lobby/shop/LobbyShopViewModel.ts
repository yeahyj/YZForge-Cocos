import type { ReadonlySignal } from '@forge/contracts';
import { computed, requireLubanRow } from '@forge/core';
import type { ShopItem, TbShopItems } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';

/** 一次商店操作给界面的反馈。 */
export interface ShopActionFeedback {
    /** 本次实际发奖或兑换成功时为 true。 */
    readonly ok: boolean;
    /** 可直接显示给玩家的结果说明。 */
    readonly toast: string;
}

/** 将商店价格、资格与余额转换为按钮文字及可点击状态。 */
export class LobbyShopViewModel {
    /** 显示当前金币和钻石。 */
    readonly summaryText: ReadonlySignal<string>;
    /** 当前可立即领取免费补给时为 true。 */
    readonly canClaimFree: ReadonlySignal<boolean>;
    /** 区分可领取、已领取和待核对。 */
    readonly dailyStatus: ReadonlySignal<ReturnType<AccountStore['dailyFreeStatus']>>;
    /** 每日补给按钮的文字，会响应领取或核单结果。 */
    readonly freeButtonCaption: ReadonlySignal<string>;
    /** 钻石袋按钮的实际报价或首购资格提示。 */
    readonly packButtonCaption: ReadonlySignal<string>;
    /** 资格可确定且金币足够时为 true。 */
    readonly canBuyPack: ReadonlySignal<boolean>;

    private readonly freeRow: ShopItem;
    private readonly packRow: ShopItem;

    /** 传入当前账户与商品表，从表中读取免费补给和钻石袋。 */
    constructor(
        private readonly account: AccountStore,
        shopTable: TbShopItems,
    ) {
        this.freeRow = requireLubanRow(shopTable, 'daily_free', 'TbShopItems');
        this.packRow = requireLubanRow(shopTable, 'gem_pouch', 'TbShopItems');

        this.summaryText = computed(
            () => `当前余额 — 金币: ${this.account.gold()}  |  钻石: ${this.account.diamonds()}`,
        );
        this.dailyStatus = computed(() => this.account.dailyFreeStatus());
        this.canClaimFree = computed(() => this.dailyStatus() === 'available');
        this.freeButtonCaption = computed(() => {
            const status = this.dailyStatus();
            if (status === 'pending-recovery') return `${this.freeRow.title} (查询到账状态)`;
            return status === 'available'
                ? `${this.freeRow.title} (+${this.freeRow.rewardDiamonds} 钻石)`
                : `${this.freeRow.title} (今日已领)`;
        });
        const reward = computed(() => this.account.rewardFor(this.packRow));
        this.canBuyPack = computed(
            () => reward() !== 'pending-recovery' && this.account.gold() >= this.packRow.costGold,
        );
        this.packButtonCaption = computed(() => {
            const diamonds = reward();
            if (diamonds === 'pending-recovery') return `${this.packRow.title} (首购资格待核对)`;
            return `${this.packRow.title}: ${this.packRow.costGold} 金币 → +${diamonds} 钻石`;
        });
    }

    /** 按当前配表金额领取当天补给，返回提示文字。 */
    claimFree(): ShopActionFeedback {
        const res = this.account.claimDailyFree(this.freeRow.rewardDiamonds);
        if (res === 'pending-recovery') return { ok: false, toast: '这笔补给的到账记录待核对' };
        return res === 'claimed'
            ? { ok: true, toast: `领取成功 +${this.freeRow.rewardDiamonds} 钻石` }
            : { ok: false, toast: '今日免费补给已领取' };
    }

    /** 用已有订单号重试，省略时创建新单。返回本单的实际兑换反馈。 */
    buyPack(orderId = this.account.reserveActionId()): ShopActionFeedback {
        const res = this.account.buy(orderId, this.packRow);
        if (res.status === 'pending-recovery') return { ok: false, toast: '这笔兑换的到账记录待核对' };
        if (res.status === 'already-purchased') return { ok: false, toast: '这笔兑换已到账' };
        return res.status === 'purchased'
            ? { ok: true, toast: '兑换成功 +' + res.rewardDiamonds + ' 钻石' }
            : { ok: false, toast: '金币不足，先去果园收获果实吧' };
    }
}
