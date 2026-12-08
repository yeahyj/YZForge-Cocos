import { LobbyAssets, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
import type { LobbyViewContext } from '../LobbyModuleEntry';
import { definePopup } from '@forge/runtime/cocos-views';
import { _decorator } from 'cc';
import type { ViewSessionHandle } from '@forge/contracts';
import { effect } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { TbShopItems } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';
import { LobbyShopPopupBinding } from './LobbyShopPopupBinding';
import { LobbyShopViewModel } from './LobbyShopViewModel';

const { ccclass } = _decorator;

export interface LobbyShopDeps {
    readonly account: AccountStore;
    readonly shopTable: TbShopItems;
    readonly toasts: ToastPort;
}

@ccclass('lobby.LobbyShopPopup')
export class LobbyShopPopup extends LobbyShopPopupBinding<void, void, LobbyShopDeps> {
    protected override enableDefaultPopupTransition = true;

    protected override onBind(session: ViewSessionHandle<void, void>, deps: LobbyShopDeps): void {
        const { account, shopTable, toasts } = deps;
        const vm = new LobbyShopViewModel(account, shopTable);

        this.lblTitle.string = '补给商店';

        effect(() => {
            this.lblSummary.string = vm.summaryText();
            this.lblClaimFree.string = vm.freeButtonCaption();
            this.btnClaimFree.interactable = vm.dailyStatus() !== 'claimed';
            this.lblBuyPack.string = vm.packButtonCaption();
            this.btnBuyPack.interactable = vm.canBuyPack();
        }, session.scope);

        this.bindClick(this.btnClaimFree, () => {
            toasts.show(vm.claimFree().toast);
        });
        this.bindClick(this.btnBuyPack, () => {
            try {
                toasts.show(vm.buyPack().toast);
            } catch (error) {
                console.error('[Shop] Cannot save exchange', error);
                toasts.show('本次兑换暂未确认，请检查存档后重试');
            }
        });
        this.bindClick(this.btnClose, () => {
            void session.finish();
        });
    }
}

export const ShopPopup = definePopup({
    key: LobbyShopPopupKey,
    prefab: LobbyAssets.shopPrefab,
    component: LobbyShopPopup,
    tests: ['tests/starter-slices.test.ts', 'tools/forge/preview-smoke.mjs'],
    cache: 'keepOne',
    tables: { shopTable: [LobbyAssets.shopItemsTable, TbShopItems] },
    prepare({ account, toasts }: LobbyViewContext, _params, tables) {
        return { account, toasts, ...tables };
    },
});
