import type { ReadonlySignal } from '@forge/contracts';
import { computed, requireLubanRow } from '@forge/core';
import type { ShopItem, TbShopItems } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';

export interface ShopActionFeedback {
    readonly ok: boolean;
    readonly toast: string;
}

/**
 * Pure TypeScript ViewModel for `LobbyShopPopup`.
 * Reads Luban `TbShopItems` directly and mutates `AccountStore` without any intermediate `*Service` wrapper.
 */
export class LobbyShopViewModel {
    readonly summaryText: ReadonlySignal<string>;
    readonly canClaimFree: ReadonlySignal<boolean>;
    readonly dailyStatus: ReadonlySignal<ReturnType<AccountStore['dailyFreeStatus']>>;
    readonly freeButtonCaption: ReadonlySignal<string>;
    readonly packButtonCaption: ReadonlySignal<string>;
    readonly canBuyPack: ReadonlySignal<boolean>;

    private readonly freeRow: ShopItem;
    private readonly packRow: ShopItem;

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

    claimFree(): ShopActionFeedback {
        const res = this.account.claimDailyFree(this.freeRow.rewardDiamonds);
        if (res === 'pending-recovery') return { ok: false, toast: '这笔补给的到账记录待核对' };
        return res === 'claimed'
            ? { ok: true, toast: `领取成功 +${this.freeRow.rewardDiamonds} 钻石` }
            : { ok: false, toast: '今日免费补给已领取' };
    }

    buyPack(orderId = this.account.reserveActionId()): ShopActionFeedback {
        const res = this.account.buy(orderId, this.packRow);
        if (res.status === 'pending-recovery') return { ok: false, toast: '这笔兑换的到账记录待核对' };
        if (res.status === 'already-purchased') return { ok: false, toast: '这笔兑换已到账' };
        return res.status === 'purchased'
            ? { ok: true, toast: '兑换成功 +' + res.rewardDiamonds + ' 钻石' }
            : { ok: false, toast: '金币不足，先去果园收获果实吧' };
    }
}
