import { _decorator, type Node } from 'cc';
import { definePage } from '@forge/runtime/cocos-views';
import type { ViewSessionHandle } from '@forge/contracts';
import { StartPageKey, startPrefab, InfoPopupKey, type StartContext } from '@code/shared/contracts/app-contract';
import { LobbyStartPageBinding } from './LobbyStartPageBinding.ts';
import { fit, paint } from './style.ts';

const { ccclass } = _decorator;
/** 初始页面。 */
@ccclass('lobby.LobbyStartPage')
export class LobbyStartPage extends LobbyStartPageBinding<void, void, StartContext<Node>> {
    protected override onBind(session: ViewSessionHandle<void, void>, { ui }: StartContext<Node>) {
        fit(this.forgePanel!, session.scope);
        paint(this.btnOpen.node);

        this.bindClick(this.btnOpen, () => {
            void ui.open(InfoPopupKey, '在 LobbyStartPage.ts 定制首屏。', { owner: session.scope }).then((result) => {
                if (result.status === 'failed') console.error(result.error);
            });
        });
    }
}
/** 首屏视图声明。 */
export const StartPage = definePage({
    key: StartPageKey,
    prefab: startPrefab,
    component: LobbyStartPage,
    tests: ['tools/forge/preview-smoke.mjs'],
    prepare(ctx: StartContext<Node>) {
        return ctx;
    },
});
