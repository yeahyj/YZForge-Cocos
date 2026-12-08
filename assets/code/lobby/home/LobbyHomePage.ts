import { _decorator, type Node } from 'cc';
import type { RedDotEngineContract, UIManagerContract, ViewSessionHandle } from '@forge/contracts';
import { effect, forgeInvariant } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { BattleStagePageKey } from '@code/shared/contracts/battle-contract';
import { LobbyRedDots, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
import type { AccountStore } from '../account/AccountStore';
import { LobbyHomePageBinding } from './LobbyHomePageBinding';
import { LobbyHomeViewModel } from './LobbyHomeViewModel';

const { ccclass } = _decorator;

export interface LobbyHomeDeps {
    readonly account: AccountStore;
    readonly ui: UIManagerContract<Node>;
    readonly redDots: RedDotEngineContract<Node>;
    readonly toasts: ToastPort;
}

@ccclass('lobby.LobbyHomePage')
export class LobbyHomePage extends LobbyHomePageBinding<void, void> {
    private deps?: LobbyHomeDeps;

    attachDeps(deps: LobbyHomeDeps): this {
        this.deps = deps;
        return this;
    }

    protected override onBind(session: ViewSessionHandle<void, void>): void {
        forgeInvariant(this.deps !== undefined, 'LOBBY_DEPS_MISSING', 'LobbyHomePage requires attached dependencies');
        const { account, ui, redDots, toasts } = this.deps;
        const vm = new LobbyHomeViewModel(account);

        this.lblTitle.string = 'YZForge 脚手架主城';

        effect(() => {
            this.lblWallet.string = vm.walletSummary();
        }, session.scope);

        redDots.bindNode(LobbyRedDots.shopFree, this.nodeShopRed, session.scope);

        this.bindClick(this.btnShop, () => {
            void ui.open(LobbyShopPopupKey, undefined, { owner: session.scope }).then((result) => {
                if (result.status === 'failed' && !session.scope.disposed) toasts.show('商店加载失败，请重试');
            });
        });

        this.bindClick(this.btnPlay, () => {
            void ui.open(BattleStagePageKey, vm.startBattle(1)).then((result) => {
                if (session.scope.disposed) return;
                if (result.status === 'completed' && result.value.earnedGold > 0) {
                    toasts.show(
                        `果园丰收 ${result.value.harvestedFruit} 颗果实，获得 +${result.value.earnedGold} 金币！`,
                    );
                } else if (result.status === 'failed') {
                    toasts.show('果园加载失败，请重试');
                }
            });
        });
    }
}
