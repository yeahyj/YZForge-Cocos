import { defineViewKey, type OpenResult, type NavigationResult } from '@forge/contracts';
import { popupStep } from '@forge/runtime';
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

declare const view: LobbyViewContext;
const page = defineViewKey<{ id: number }, string, 'page'>('test.page', 'page');
const option = defineViewKey<number, boolean, 'popup'>('test.option', 'popup');
view.ui.navigate(page, { id: 42 }) satisfies Promise<NavigationResult<string>>;
view.ui.history(page)[0].params.id satisfies number;
view.ui.back() satisfies Promise<boolean>;
view.ui.registerLink('test', page, () => ({ id: 1 }), view.scope);
view.ui.openLink('test', {}) satisfies Promise<NavigationResult<unknown>>;
view.ui.sequence([popupStep(option, 7), popupStep(LobbyShopPopupKey)]) satisfies Promise<
    OpenResult<readonly [boolean, void]>
>;
// @ts-expect-error Pages require the key's declared parameters.
view.ui.navigate(page);
// @ts-expect-error Only pages are navigable.
view.ui.navigate(LobbyShopPopupKey);
// @ts-expect-error External links must decode the page's declared parameter type.
view.ui.registerLink('invalid', page, () => ({ id: 'no' }), view.scope);
// @ts-expect-error Popup payloads are checked when creating the step.
view.ui.sequence([popupStep(option, 'invalid')]);
