import {
    defineViewKey,
    defineAssetKey,
    type AssetCacheContract,
    type ScopeContract,
    type UIManagerContract,
} from '@forge/contracts';

/** 首屏的安装依赖。 */
export interface StartContext<N> {
    /** 分包生命周期。 */
    readonly scope: ScopeContract;
    /** 视图注册和导航。 */
    readonly ui: UIManagerContract<N>;
    /** 按需加载的资源。 */
    readonly assets: AssetCacheContract;
}
/** 首屏。 */
export const StartPageKey = defineViewKey<void, void, 'page'>('lobby.start', 'page');
/** 说明弹窗，参数为说明文字。 */
export const InfoPopupKey = defineViewKey<string, void, 'popup'>('lobby.info', 'popup');
/** 首屏预制体。 */
export const startPrefab = defineAssetKey<'Prefab'>(
    'lobby/start-prefab',
    'res-lobby',
    'prefabs/LobbyStartPage',
    'Prefab',
);
/** 说明弹窗预制体。 */
export const infoPrefab = defineAssetKey<'Prefab'>(
    'lobby/info-prefab',
    'res-lobby',
    'prefabs/LobbyInfoPopup',
    'Prefab',
);
