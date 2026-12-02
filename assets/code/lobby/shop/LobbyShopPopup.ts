import { _decorator, Button } from 'cc';
import type { ViewSessionHandle } from '@forge/contracts';
import { effect, forgeInvariant } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import type { TbShopItems } from '@code/shared/contracts/cfg/schema';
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
export class LobbyShopPopup extends LobbyShopPopupBinding<void, void> {
    protected override enableDefaultPopupTransition = true;
    private deps?: LobbyShopDeps;

    attachDeps(deps: LobbyShopDeps): this {
        this.deps = deps;
        return this;
    }

    protected override onBind(session: ViewSessionHandle<void, void>): void {
        forgeInvariant(this.deps !== undefined, 'SHOP_DEPS_MISSING', 'LobbyShopPopup requires attached dependencies');
        const { account, shopTable, toasts } = this.deps;
        const vm = new LobbyShopViewModel(account, shopTable);

        this.lblTitle.string = '补给商店';

        effect(() => {
            this.lblSummary.string = vm.summaryText();
            this.lblClaimFree.string = vm.freeButtonCaption();
            this.btnClaimFree.interactable = vm.canClaimFree();
            this.lblBuyPack.string = vm.packButtonCaption();
            this.btnBuyPack.interactable = vm.canBuyPack();
        }, session.scope);

        const bindClick = (btn: Button, handler: () => void) => {
            const wrapped = () => {
                if (!session.isInputLocked()) handler();
            };
            btn.node.on(Button.EventType.CLICK, wrapped);
            session.scope.onDispose(() => {
                if (btn.node.isValid) btn.node.off(Button.EventType.CLICK, wrapped);
            });
        };

        bindClick(this.btnClaimFree, () => {
            toasts.show(vm.claimFree().toast);
        });
        bindClick(this.btnBuyPack, () => {
            toasts.show(vm.buyPack().toast);
        });
        bindClick(this.btnClose, () => {
            void session.finish();
        });
    }
}
