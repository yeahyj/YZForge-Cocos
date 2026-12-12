import { Color, Graphics, UITransform, view, type Node } from 'cc';
import { watchCocosViewport } from '@forge/runtime/cocos-bridge';
import type { ScopeContract } from '@forge/contracts';

/** 纯色圆角底板，尺寸跟随预制体。 */
export function paint(node: Node, color = '#6EE2C3') {
    const g = node.getComponent(Graphics) ?? node.addComponent(Graphics);
    const { width: w, height: h } = node.getComponent(UITransform)!;
    g.clear();
    g.fillColor = new Color().fromHEX(color);
    g.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) * 0.13);
    g.fill();
}

/** 在窄屏或矮屏上保留页边距。 */
export function fit(panel: Node, scope: ScopeContract) {
    paint(panel, '#183347');
    const resize = () => {
        const { width, height } = view.getVisibleSize();
        const size = panel.getComponent(UITransform)!;
        const scale = Math.min(1, width / (size.width + 48), height / (size.height + 48));
        panel.setScale(scale, scale, 1);
    };
    resize();
    watchCocosViewport(scope, resize, panel, false);
}
