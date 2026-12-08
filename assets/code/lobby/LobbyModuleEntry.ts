import { _decorator, type Node } from 'cc';
import { computed, parseLubanTable } from '@forge/core';
import { createCocosPrefabViewFactory } from '@forge/runtime/cocos-bridge';
import type { AccountInstallContext, LobbyInstallContext, LobbyModule } from '@code/shared/contracts/app-contract';
import { TbShopItems } from '@code/shared/contracts/cfg/schema';
import {
    LOBBY_ENTRY_CLASS,
    LobbyAssets,
    LobbyHomePageKey,
    LobbyRedDots,
    LobbyShopPopupKey,
} from '@code/shared/contracts/lobby-contract';
import { AccountStore } from './account/AccountStore';
import { LobbyHomePage } from './home/LobbyHomePage';
import { LobbyShopPopup } from './shop/LobbyShopPopup';

const { ccclass } = _decorator;

/**
 * Coarse `code-lobby` Bundle Entry.
 * The account is available to battle before lobby view registration.
 */
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry {
    install({ calendarClock, storage }: AccountInstallContext): LobbyModule<Node> {
        const account = new AccountStore(storage, () => calendarClock.dayKey());
        return {
            settleBattle: (result) => {
                account.settleBattleReward(result.runId, result.earnedGold);
            },
            registerViews: (context) => this.registerViews(account, context),
        };
    }

    private registerViews(
        account: AccountStore,
        { scope, ui, assets, redDots, toasts }: LobbyInstallContext<Node>,
    ): void {
        const shopFreeSignal = computed(() => account.canClaimDailyFree());
        redDots.bindSignal(LobbyRedDots.shopFree, shopFreeSignal, scope);

        const homeFactory = createCocosPrefabViewFactory<void, void, LobbyHomePage>(LobbyHomePage, {
            popupTransition: false,
            onCreated: (view) => {
                view.attachDeps({ account, ui, redDots, toasts });
            },
        });
        scope.own(
            ui.register({
                key: LobbyHomePageKey,
                prefab: LobbyAssets.homePrefab,
                cachePolicy: 'keepOne',
                createView: (prefab) => homeFactory(prefab),
            }),
        );

        const shopFactory = createCocosPrefabViewFactory<void, void, LobbyShopPopup>(LobbyShopPopup, {
            popupTransition: true,
        });
        scope.own(
            ui.register({
                key: LobbyShopPopupKey,
                prefab: LobbyAssets.shopPrefab,
                preloadAssets: [LobbyAssets.shopItemsTable],
                modal: true,
                cachePolicy: 'keepOne',
                createView: (prefab) => {
                    const shopTable = parseLubanTable(
                        TbShopItems,
                        assets.getSync(LobbyAssets.shopItemsTable),
                        LobbyAssets.shopItemsTable.id,
                    );
                    return shopFactory(prefab).attachDeps({ account, shopTable, toasts });
                },
            }),
        );
    }
}
