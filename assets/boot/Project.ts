import type { Node } from 'cc';
import { loadInstaller, type createCocosApp } from '../forge/runtime/cocos-app.ts';
import { createToasts, showLobbyRetry } from './BootFeedback';
import type { BattleInstallContext, LobbyInstallContext } from '@code/shared/contracts/app-contract';
import { BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS, BattleStagePageKey } from '@code/shared/contracts/battle-contract';
import { LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS, LobbyHomePageKey } from '@code/shared/contracts/lobby-contract';

import { WalletLedger } from '@code/shared/wallet/WalletLedger';

/** 每个项目独立的存档命名空间。 */
export const savePrefix = 'yzforge:v2:';
/** 果园示例的依赖、分包和启动路线。 */
export function launch(
    app: Awaited<ReturnType<typeof createCocosApp>>,
    uiRoot: Node,
    initialStage: number,
): void | Promise<void> {
    const { scope: rootScope, ui, assets, storage, clock, calendarClock, redDots, registerFeature } = app;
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
    if (!Number.isSafeInteger(initialStage) || initialStage <= 0) {
        openLobby();
        return;
    }
    void ui
        .open(BattleStagePageKey, { stageId: initialStage, runId: wallet.reserveActionId() }, { owner: rootScope })
        .then((result) => {
            if (rootScope.disposed || (result.status === 'cancelled' && ui.stack.peek().pages.length)) return;
            if (result.status === 'failed') {
                console.error('[GameRoot] Battle unavailable', result.error);
                toasts.show('关卡加载失败，正在返回大厅');
            }
            openLobby();
        });
}
