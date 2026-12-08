import { defineAssetKey, defineRedDotKey, defineViewKey } from '@forge/contracts';

/** 大厅逻辑所在的 Creator 代码分包名。 */
export const LOBBY_CODE_BUNDLE = 'code-lobby';
/** 大厅分包加载成功后要查找的 ccclass 注册名。 */
export const LOBBY_ENTRY_CLASS = 'lobby.LobbyModuleEntry';

/** 打开大厅页面使用的键，调用时无需业务参数。 */
export const LobbyHomePageKey = defineViewKey<void, void, 'page'>('lobby.home-page', 'page');
/** 打开补给商店弹窗使用的键，调用时无需业务参数。 */
export const LobbyShopPopupKey = defineViewKey<void, void, 'popup'>('lobby.shop-popup', 'popup');

/** 大厅向界面公开的红点键。 */
export const LobbyRedDots = Object.freeze({
    /** 玩家当日有可领取补给时点亮的入口红点。 */
    shopFree: defineRedDotKey('lobby.shop_free'),
});

/** 大厅页面、商店弹窗及其配表的资源键。 */
export const LobbyAssets = Object.freeze({
    /** 大厅页面预制体。 */
    homePrefab: defineAssetKey<'Prefab'>('lobby/home-prefab', 'res-lobby', 'prefabs/LobbyHomePage', 'Prefab'),
    /** 商店弹窗预制体。 */
    shopPrefab: defineAssetKey<'Prefab'>('lobby/shop-prefab', 'res-lobby', 'prefabs/LobbyShopPopup', 'Prefab'),
    /** 大厅资源包中的商品 JSON 表。 */
    shopItemsTable: defineAssetKey<'JsonAsset'>('lobby/shop-items', 'res-lobby', 'config/shop-items', 'JsonAsset'),
});
