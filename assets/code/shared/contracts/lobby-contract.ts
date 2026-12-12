import { defineAssetKey, defineRedDotKey, defineViewKey, type AssetKey } from '@forge/contracts';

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
    /** 玩家当日有可领取免费补给时点亮的入口红点。 */
    shopFree: defineRedDotKey('lobby.shop_free'),
});

/** 大厅页面、商店弹窗、配表与商品图标的资源键。 */
export const LobbyAssets = Object.freeze({
    /** 大厅页面预制体。 */
    homePrefab: defineAssetKey<'Prefab'>('lobby/home-prefab', 'res-lobby', 'prefabs/LobbyHomePage', 'Prefab'),
    /** 商店弹窗预制体。 */
    shopPrefab: defineAssetKey<'Prefab'>('lobby/shop-prefab', 'res-lobby', 'prefabs/LobbyShopPopup', 'Prefab'),
    /** 从作物表提取的大厅选关索引。 */
    stages: defineAssetKey<'JsonAsset'>('lobby/stages', 'res-lobby', 'config/stages', 'JsonAsset'),
    /** 大厅资源包中的商品 JSON 表。 */
    shopItemsTable: defineAssetKey<'JsonAsset'>('lobby/shop-items', 'res-lobby', 'config/shop-items', 'JsonAsset'),
    /** 商品图标：每日补给礼盒。 */
    iconGift: defineAssetKey<'SpriteFrame'>(
        'lobby/icon-gift',
        'res-lobby',
        'textures/icon_gift/spriteFrame',
        'SpriteFrame',
    ),
    /** 商品图标：星辉钻石。 */
    iconDiamond: defineAssetKey<'SpriteFrame'>(
        'lobby/icon-diamond',
        'res-lobby',
        'textures/icon_diamond/spriteFrame',
        'SpriteFrame',
    ),
    /** 商品图标：果园金币。 */
    iconGold: defineAssetKey<'SpriteFrame'>(
        'lobby/icon-gold',
        'res-lobby',
        'textures/icon_gold/spriteFrame',
        'SpriteFrame',
    ),
    /** 商品图标：庄园秘宝箱。 */
    iconChest: defineAssetKey<'SpriteFrame'>(
        'lobby/icon-chest',
        'res-lobby',
        'textures/icon_chest/spriteFrame',
        'SpriteFrame',
    ),
});

const shopIconMap = new Map([
    ['gift', LobbyAssets.iconGift],
    ['diamond', LobbyAssets.iconDiamond],
    ['gold', LobbyAssets.iconGold],
    ['chest', LobbyAssets.iconChest],
]);

/** 将配置表中的 iconKey 解析为大厅资源包内的 SpriteFrame 资源键。 */
export function resolveShopIconAsset(iconKey: string): AssetKey<'SpriteFrame'> {
    return shopIconMap.get(iconKey) ?? LobbyAssets.iconGift;
}
