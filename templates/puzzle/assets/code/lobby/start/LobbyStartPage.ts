import { _decorator, type Node } from 'cc';
import { definePage } from '@forge/runtime/cocos-views';
import type { ViewSessionHandle } from '@forge/contracts';
import { StartPageKey, startPrefab, InfoPopupKey, type StartContext } from '@code/shared/contracts/app-contract';
import { LobbyStartPageBinding } from './LobbyStartPageBinding.ts';
import { fit, paint } from './style.ts';
import { effect } from '@forge/core';
import { LightsStore } from './LightsStore.ts';
import { LightsViewModel } from './LightsViewModel.ts';

const { ccclass } = _decorator;
/** 初始页面。 */
@ccclass('lobby.LobbyStartPage')
export class LobbyStartPage extends LobbyStartPageBinding<void, void, StartContext<Node>> {
    protected override onBind(session: ViewSessionHandle<void, void>, { ui }: StartContext<Node>) {
        fit(this.forgePanel!, session.scope);
        paint(this.btnOpen.node);
        const vm = new LightsViewModel(new LightsStore());
        this.bindText(this.lblNote, vm.status);
        paint(this.btnReset.node, '#FFD084');
        this.bindClick(this.btnReset, () => vm.reset());
        const cells = [
            this.btnA,
            this.btnB,
            this.btnC,
            this.btnD,
            this.btnE,
            this.btnF,
            this.btnG,
            this.btnH,
            this.btnI,
        ];
        for (const [index, cell] of cells.entries()) {
            this.bindClick(cell, () => vm.press(index));
            effect(() => paint(cell.node, vm.lit(index) ? '#FFD084' : '#31566F'), session.scope);
        }
        this.bindClick(this.btnOpen, () => {
            void ui.open(InfoPopupKey, '点击翻转十字区域，点亮全部九格。', { owner: session.scope }).then((result) => {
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
    tests: ['tests/lights.test.ts', 'tools/forge/preview-smoke.mjs'],
    prepare(ctx: StartContext<Node>) {
        return ctx;
    },
});
