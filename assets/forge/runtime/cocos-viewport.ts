import { game, Game, isValid, Node, screen, view } from 'cc';
import type { ScopeContract } from '../contracts';
import { onceCocosFrame } from './cocos-frame.ts';
import { viewportInvalidator } from './viewport-layout.ts';

/** 宿主提供的窗口调整与设备方向事件，可用于触发布局刷新。 */
interface PlatformViewport {
    /** 订阅窗口尺寸变化。 */
    onWindowResize?(fn: () => void): void;
    /** 解除窗口变化监听。 */
    offWindowResize?(fn: () => void): void;
    /** 订阅设备方向变化。 */
    onDeviceOrientationChange?(fn: () => void): void;
    /** 解除方向变化监听。 */
    offDeviceOrientationChange?(fn: () => void): void;
}
const frozenRoots = new WeakMap<Node, { holds: number; waiters: Set<() => void> }>();

/** 在过渡作用域结束前暂缓根节点下的视口重排，避免动画和布局同时修改面板。 */
export function holdTransitionLayout(root: Node, scope: ScopeContract): void {
    if (scope.disposed) return;
    const pending = frozenRoots.get(root) ?? { holds: 0, waiters: new Set<() => void>() };
    pending.holds++;
    frozenRoots.set(root, pending);
    scope.onDispose(() => {
        if (--pending.holds) return;
        frozenRoots.delete(root);
        for (const notify of pending.waiters) notify();
        pending.waiters.clear();
    });
}

/** 在窗口尺寸、方向或容器变化时合并布局刷新，返回可主动请求刷新的函数。所有监听随 scope 注销。 */
export function watchCocosViewport(
    scope: ScopeContract,
    layout: () => void,
    container?: Node,
    initial = true,
): () => void {
    let held: Set<() => void> | undefined;
    const apply = () => {
        held?.delete(invalidate);
        held = undefined;
        for (let parent = container; parent; parent = parent.parent ?? undefined) {
            const pending = frozenRoots.get(parent)?.waiters;
            if (pending) {
                held = pending;
                pending.add(invalidate);
                return;
            }
        }
        if (!container || isValid(container, true)) layout();
    };
    const invalidate = viewportInvalidator(scope, (flush) => onceCocosFrame('layout', flush), apply);
    view.on('design-resolution-changed', invalidate);
    view.on('canvas-resize', invalidate);
    screen.on('window-resize', invalidate);
    screen.on('orientation-change', invalidate);
    game.on(Game.EVENT_SHOW, invalidate);
    container?.on(Node.EventType.SIZE_CHANGED, invalidate);
    container?.on(Node.EventType.PARENT_CHANGED, invalidate);
    const channels = globalThis as { tt?: PlatformViewport; wx?: PlatformViewport };
    const host = channels.tt ?? channels.wx;
    if (host?.offWindowResize) host.onWindowResize?.(invalidate);
    if (host?.offDeviceOrientationChange) host.onDeviceOrientationChange?.(invalidate);
    scope.onDispose(() => {
        held?.delete(invalidate);
        view.off('design-resolution-changed', invalidate);
        view.off('canvas-resize', invalidate);
        screen.off('window-resize', invalidate);
        screen.off('orientation-change', invalidate);
        game.off(Game.EVENT_SHOW, invalidate);
        if (container && isValid(container)) {
            container.off(Node.EventType.SIZE_CHANGED, invalidate);
            container.off(Node.EventType.PARENT_CHANGED, invalidate);
        }
        host?.offWindowResize?.(invalidate);
        host?.offDeviceOrientationChange?.(invalidate);
    });
    if (initial) apply();
    return invalidate;
}
