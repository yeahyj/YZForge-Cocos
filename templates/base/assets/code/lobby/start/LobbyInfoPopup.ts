import { _decorator, Color, Graphics, type Node } from 'cc';
import { definePopup } from '@forge/runtime/cocos-views';
import type { ViewSessionHandle } from '@forge/contracts';
import { InfoPopupKey, infoPrefab, type StartContext } from '@code/shared/contracts/app-contract';
import { LobbyInfoPopupBinding } from './LobbyInfoPopupBinding.ts';
import { fit, paint } from './style.ts';

const { ccclass } = _decorator;
/** 可复用的说明弹窗。 */
@ccclass('lobby.LobbyInfoPopup')
export class LobbyInfoPopup extends LobbyInfoPopupBinding<string, void, string> {
    protected override onBind(session: ViewSessionHandle<string, void>, note: string) {
        const mask = this.node.getComponent(Graphics) ?? this.node.addComponent(Graphics);
        mask.clear();
        mask.fillColor = new Color(5, 13, 24, 195);
        mask.rect(-4096, -4096, 8192, 8192);
        mask.fill();
        fit(this.forgePanel!, session.scope);
        this.lblTitle.string = '说明';
        paint(this.btnClose.node);
        this.lblNote.string = note;
        this.bindClick(this.btnClose, () => {
            void session.finish();
        });
    }
}
/** 参数由调用方提供，关闭时结束会话。 */
export const InfoPopup = definePopup({
    key: InfoPopupKey,
    prefab: infoPrefab,
    component: LobbyInfoPopup,
    tests: ['tools/forge/preview-smoke.mjs'],
    cache: 'keepOne',
    prepare(_ctx: StartContext<Node>, params) {
        return params;
    },
});
