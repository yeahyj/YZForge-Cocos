import type { LobbyViewContext } from '../LobbyModuleEntry';
import { definePage } from '@forge/runtime/cocos-views';
import { _decorator, type Node } from 'cc';
import type { RedDotEngineContract, UIManagerContract, ViewSessionHandle } from '@forge/contracts';
import { effect } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { BattleStagePageKey, type BattleStageParams } from '@code/shared/contracts/battle-contract';
import { LobbyAssets, LobbyHomePageKey, LobbyRedDots, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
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
export class LobbyHomePage extends LobbyHomePageBinding<void, void, LobbyHomeDeps> {
    protected override onBind(session: ViewSessionHandle<void, void>, deps: LobbyHomeDeps): void {
        const { account, ui, redDots, toasts } = deps;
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
            let stage: BattleStageParams;
            try {
                stage = vm.startBattle(1);
            } catch (error) {
                console.error('[Lobby] Cannot reserve battle', error);
                toasts.show('暂时无法分配局号，请检查存档后重试');
                return;
            }
            void ui.open(BattleStagePageKey, stage).then((result) => {
                if (session.scope.disposed) return;
                if (result.status === 'completed' && result.value.settlement === 'credited') {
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

export const HomePage = definePage({
    key: LobbyHomePageKey,
    prefab: LobbyAssets.homePrefab,
    component: LobbyHomePage,
    tests: ['tests/starter-slices.test.ts', 'tools/forge/preview-smoke.mjs'],
    cache: 'keepOne',
    prepare({ account, ui, redDots, toasts }: LobbyViewContext) {
        return { account, ui, redDots, toasts };
    },
});
