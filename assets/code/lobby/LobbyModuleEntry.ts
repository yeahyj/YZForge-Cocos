import { _decorator, type Node } from 'cc';
import { computed, parseLubanTable } from '@forge/core';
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
 * Registers the account and both views. Each view declares its assets at the point of use.
 */
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry implements FeatureBundleInstaller<Node> {
    install(ctx: FeatureBundleInstallContext<Node>): void {
        const { rootScope, ui, assets, redDots, calendarClock, storageBackend, persist, toasts } = ctx;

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
        });
        rootScope.own(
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
