import { defineAssetKey, defineRedDotKey, defineViewKey } from '@forge/contracts';

export const LOBBY_CODE_BUNDLE = 'code-lobby';
export const LOBBY_ENTRY_CLASS = 'lobby.LobbyModuleEntry';

export const LobbyHomePageKey = defineViewKey<void, void, 'page'>('lobby.home-page', 'page');
export const LobbyShopPopupKey = defineViewKey<void, void, 'popup'>('lobby.shop-popup', 'popup');

export const LobbyRedDots = Object.freeze({
    shopFree: defineRedDotKey('lobby.shop_free'),
});

export const LobbyAssets = Object.freeze({
    homePrefab: defineAssetKey<'Prefab'>('lobby/home-prefab', 'res-lobby', 'prefabs/LobbyHomePage', 'Prefab'),
    shopPrefab: defineAssetKey<'Prefab'>('lobby/shop-prefab', 'res-lobby', 'prefabs/LobbyShopPopup', 'Prefab'),
    shopItemsTable: defineAssetKey<'JsonAsset'>('lobby/shop-items', 'res-lobby', 'config/shop-items', 'JsonAsset'),
});
