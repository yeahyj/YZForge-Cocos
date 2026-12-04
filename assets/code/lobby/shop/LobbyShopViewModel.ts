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
        this.canClaimFree = computed(() => this.account.canClaimDailyFree());
        this.freeButtonCaption = computed(() =>
            this.canClaimFree()
                ? `${this.freeRow.title} (+${this.freeRow.rewardDiamonds} 钻石)`
                : `${this.freeRow.title} (今日已领)`,
        );
        this.canBuyPack = computed(() => this.account.gold() >= this.packRow.costGold);
        this.packButtonCaption = computed(
            () => `${this.packRow.title}: ${this.packRow.costGold} 金币 → +${this.packRow.rewardDiamonds} 钻石`,
        );
    }

    claimFree(): ShopActionFeedback {
        const res = this.account.claimDailyFree(this.freeRow.rewardDiamonds);
        return res === 'claimed'
            ? { ok: true, toast: `领取成功 +${this.freeRow.rewardDiamonds} 钻石` }
            : { ok: false, toast: '今日免费补给已领取' };
    }

    buyPack(orderId = this.account.reserveActionId()): ShopActionFeedback {
        const res = this.account.buyWithGold(
            orderId,
            this.packRow.id,
            this.packRow.costGold,
            this.packRow.rewardDiamonds,
        );
        if (res === 'already-purchased') return { ok: false, toast: '这笔兑换已到账' };
        return res === 'purchased'
            ? { ok: true, toast: `兑换成功 +${this.packRow.rewardDiamonds} 钻石` }
            : { ok: false, toast: '金币不足，先去果园收获果实吧' };
    }
}
