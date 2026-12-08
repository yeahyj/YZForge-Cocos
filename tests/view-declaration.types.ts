import { LobbyAssets, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
import { definePopup } from '@forge/runtime/cocos-views';
import { LobbyShopPopup } from '../assets/code/lobby/shop/LobbyShopPopup';
import type { LobbyViewContext } from '../assets/code/lobby/LobbyModuleEntry';

const shop = { key: LobbyShopPopupKey, prefab: LobbyAssets.shopPrefab, component: LobbyShopPopup };

definePopup({
    ...shop,
    // @ts-expect-error The component requires its shop table, account and toast port.
    prepare: () => ({}),
});
definePopup({
    ...shop,
    // @ts-expect-error Returning only the account omits two required dependencies.
    prepare: (ctx: LobbyViewContext) => ({ account: ctx.account }),
});
definePopup({
    ...shop,
    // @ts-expect-error Inferred asynchronous returns must also include the table and toast port.
    prepare: async (ctx: LobbyViewContext) => ({ account: ctx.account }),
});
