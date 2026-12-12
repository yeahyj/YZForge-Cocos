import { _decorator, Node } from 'cc';
import type { UIManager } from '@forge/runtime';
import { createCocosApp, loadInstaller } from '../forge/runtime/cocos-app.ts';
import { createToasts, showStartupError, showLobbyRetry } from './BootFeedback';
import { ForgeComponent } from '@forge/runtime/forge-component';
import type { BattleInstallContext, LobbyInstallContext } from '@code/shared/contracts/app-contract';
import { BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS, BattleStagePageKey } from '@code/shared/contracts/battle-contract';
import { LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS, LobbyHomePageKey } from '@code/shared/contracts/lobby-contract';

import { WalletLedger } from '@code/shared/wallet/WalletLedger';

const { ccclass, property } = _decorator;

/** Bootstrap 场景的启动组件。它取得存档写入权后创建钱包、窗口和资源缓存，按需安装大厅或战斗分包。 */
@ccclass('boot.GameRoot')
export class GameRoot extends ForgeComponent {
    @property(Node) private uiRoot: Node | null = null;

    /** 在 Creator 中设为 0 启动大厅，设为正整数直接进入对应关卡。 */
    @property({ tooltip: 'Positive stage ID starts directly in battle' }) initialBattleStage = 0;
    private windows?: UIManager<Node>;
    /** 取得已启动的窗口管理器，启动完成前或场景销毁后为 undefined。 */
    get uiManager() {
        return this.windows;
    }

    /** 场景启动时建立应用作用域，等存档就绪再打开首个页面。 */
    protected start(): void {
        const owner = this.scope;
        const uiRoot = this.uiRoot ?? this.node;
        void createCocosApp({ rootNode: uiRoot, owner, savePrefix: 'yzforge:v2:' })
            .then((app) => {
                if (app.scope.disposed) return;
                try {
                    this.launch(app, uiRoot);
                } catch (error) {
                    app.scope.dispose();
                    throw error;
                }
            })
            .catch((error: unknown) => {
                if (owner.disposed) return;
                console.error('[GameRoot] Cannot start game', error);
                showStartupError(uiRoot, owner, error);
            });
    }

    private launch(app: Awaited<ReturnType<typeof createCocosApp>>, uiRoot: Node) {
        const { scope: rootScope, ui, assets, storage, clock, calendarClock, redDots, registerFeature } = app;
        this.windows = ui;
        rootScope.onDispose(() => {
            this.windows = undefined;
        });

        const toasts = createToasts(uiRoot, rootScope, app.host);
        const wallet = new WalletLedger(storage);
        app.preview?.probe('signals', () => ({ gold: wallet.gold.peek(), diamonds: wallet.diamonds.peek() }));
        app.preview?.probe('toasts', () => toasts.inspect());
        registerFeature(
            'lobby.',
            () => loadInstaller<LobbyInstallContext<Node>>(LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS),
            (scope) => ({ scope, ui, assets, redDots, toasts, wallet, calendarClock }),
        );
        registerFeature(
            'battle.',
            () => loadInstaller<BattleInstallContext<Node>>(BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS),
            (scope) => ({
                scope,
                ui,
                assets,
                toasts,
                clock,
                settleBattle: (reward) => wallet.settleBattle(reward),
            }),
        );

        const openLobby = () => {
            if (rootScope.disposed) return;
            void ui.open(LobbyHomePageKey, undefined, { owner: rootScope }).then((result) => {
                if (result.status !== 'failed' || rootScope.disposed) return;
                console.error('[GameRoot] Lobby unavailable', result.error);

                showLobbyRetry(uiRoot, rootScope, openLobby);
            });
        };
        if (!Number.isSafeInteger(this.initialBattleStage) || this.initialBattleStage <= 0) {
            openLobby();
            return;
        }
        void ui
            .open(
                BattleStagePageKey,
                { stageId: this.initialBattleStage, runId: wallet.reserveActionId() },
                { owner: rootScope },
            )
            .then((result) => {
                if (rootScope.disposed || (result.status === 'cancelled' && ui.stack.peek().pages.length)) return;
                if (result.status === 'failed') {
                    console.error('[GameRoot] Battle unavailable', result.error);
                    toasts.show('关卡加载失败，正在返回大厅');
                }
                openLobby();
            });
    }
}
