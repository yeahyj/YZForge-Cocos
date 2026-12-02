import { _decorator, Button, type Node } from 'cc';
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

        const onShopClick = () => {
            if (session.isInputLocked()) return;
            void ui.modal(LobbyShopPopupKey, undefined, { owner: session.scope });
        };
        this.btnShop.node.on(Button.EventType.CLICK, onShopClick);
        session.scope.onDispose(() => {
            if (this.btnShop.node.isValid) {
                this.btnShop.node.off(Button.EventType.CLICK, onShopClick);
            }
        });

        const onPlayClick = () => {
            if (session.isInputLocked()) return;
            void (async () => {
                const res = await ui.modal(BattleStagePageKey, { stageId: 1 }, { owner: session.scope });
                const feedback = vm.applyBattleResult(res);
                if (feedback) {
                    toasts.show(feedback);
                }
            })();
        };
        this.btnPlay.node.on(Button.EventType.CLICK, onPlayClick);
        session.scope.onDispose(() => {
            if (this.btnPlay.node.isValid) {
                this.btnPlay.node.off(Button.EventType.CLICK, onPlayClick);
            }
        });
    }
}
