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

/** 大厅页面在挂载时收到的服务。 */
export interface LobbyHomeDeps {
    /** 提供金币、钻石与新操作编号。 */
    readonly account: AccountStore;
    /** 打开商店弹窗或进入果园。 */
    readonly ui: UIManagerContract<Node>;
    /** 把商店补给资格显示为红点。 */
    readonly redDots: RedDotEngineContract<Node>;
    /** 显示加载失败或奖励到账的短提示。 */
    readonly toasts: ToastPort;
}

/** 大厅页面组件，显示钱包、绑定商店红点并提供商店和果园入口。 */
@ccclass('lobby.LobbyHomePage')
export class LobbyHomePage extends LobbyHomePageBinding<void, void, LobbyHomeDeps> {
    /** 订阅当前会话的钱包数据，给按钮注册当前页面的点击处理。 */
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

/** 大厅页面的注册声明，允许关闭后缓存一份可复用的界面。 */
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
