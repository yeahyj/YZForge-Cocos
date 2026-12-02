import { _decorator, type Node } from 'cc';
import { computed } from '@forge/core';
import { acquireLubanTable } from '@forge/runtime';
import { createCocosPrefabViewFactory } from '@forge/runtime/cocos-bridge';
import type { FeatureBundleInstallContext, FeatureBundleInstaller } from '@code/shared/contracts/app-contract';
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
 * Loads Lobby Luban tables on `rootScope`, registers stores, RedDot signals, and ViewDescriptors.
 */
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry implements FeatureBundleInstaller<Node> {
    async install(ctx: FeatureBundleInstallContext<Node>): Promise<void> {
        const { rootScope, ui, assets, redDots, calendarClock, storageBackend, persist, toasts } = ctx;

        const shopTable = await acquireLubanTable(assets, LobbyAssets.shopItemsTable, TbShopItems, rootScope);
        if (rootScope.disposed) return;

        const account = new AccountStore(storageBackend, persist, () => calendarClock.dayKey());

        const shopFreeSignal = computed(() => account.canClaimDailyFree());
        redDots.bindSignal(LobbyRedDots.shopFree, shopFreeSignal, rootScope);

        const homeFactory = createCocosPrefabViewFactory<void, void, LobbyHomePage>(LobbyHomePage, {
            popupTransition: false,
            onCreated: (view) => {
                view.attachDeps({ account, ui, redDots, toasts });
            },
        });
        rootScope.own(
            ui.register({
                key: LobbyHomePageKey,
                prefab: LobbyAssets.homePrefab,
                cachePolicy: 'keepOne',
                createView: (prefab) => homeFactory(prefab),
            }),
        );

        const shopFactory = createCocosPrefabViewFactory<void, void, LobbyShopPopup>(LobbyShopPopup, {
            popupTransition: true,
            onCreated: (view) => {
                view.attachDeps({ account, shopTable, toasts });
            },
        });
        rootScope.own(
            ui.register({
                key: LobbyShopPopupKey,
                prefab: LobbyAssets.shopPrefab,
                modal: true,
                cachePolicy: 'keepOne',
                createView: (prefab) => shopFactory(prefab),
            }),
        );
    }
}
