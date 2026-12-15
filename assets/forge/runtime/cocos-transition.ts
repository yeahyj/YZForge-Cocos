import { Node, tween, UIOpacity } from 'cc';
import { DEBUG, PREVIEW } from 'cc/env';
import type { ScopeContract } from '../contracts';
import { holdTransitionLayout } from './cocos-viewport.ts';
import { TransformOwnership } from './transform-ownership.ts';

const ownership = new TransformOwnership(DEBUG || PREVIEW);

/** 对面板播放缩放与透明度入场或退场动画，时长用秒。作用域结束时停止并恢复动画前的值。 */
export function playCocosScaleFadeTransition(
    panel: Node,
    mode: 'enter' | 'exit',
    seconds: number,
    scope: ScopeContract,
    layoutRoot = panel,
): Promise<void> {
    if (scope.disposed) return Promise.resolve();
    const opacity = panel.getComponent(UIOpacity) ?? panel.addComponent(UIOpacity);
    holdTransitionLayout(layoutRoot, scope);
    const lease = ownership.claim(
        [
            { target: panel, field: 'scale' },
            { target: opacity, field: 'opacity' },
        ],
        mode + ' ' + panel.name,
        scope,
    );
    const base = panel.scale.clone(),
        baseAlpha = opacity.opacity;
    const entering = mode === 'enter';
    const state = { progress: 0 };
    function apply() {
        const factor = entering ? 0.88 + 0.12 * state.progress : 1 - 0.08 * state.progress;
        if (panel.isValid) panel.setScale(base.x * factor, base.y * factor, base.z);
        if (opacity.isValid) opacity.opacity = baseAlpha * (entering ? state.progress : 1 - state.progress);
    }
    function restore() {
        if (panel.isValid) panel.setScale(base);
        if (opacity.isValid) opacity.opacity = baseAlpha;
    }
    return new Promise<void>((resolve) => {
        const animation = tween(state)
            .to(seconds, { progress: 1 }, { onUpdate: () => lease.write(apply) })
            .call(() => resolve());
        scope.onDispose(() => {
            try {
                animation.stop();
                lease.write(restore);
            } finally {
                // 租约也受 scope 托管。宿主还原失败时依旧唤醒等待过渡的窗口。
                resolve();
            }
        });
        lease.write(apply);
        animation.start();
    });
}
