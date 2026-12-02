import { director, Director, game, Game, isValid, Node, screen, view } from 'cc';
import type { ScopeContract } from '../contracts';
import { viewportInvalidator } from './viewport-layout';

interface PlatformViewport {
    onWindowResize?(fn: () => void): void;
    offWindowResize?(fn: () => void): void;
    onDeviceOrientationChange?(fn: () => void): void;
    offDeviceOrientationChange?(fn: () => void): void;
}
const frozenRoots = new WeakMap<Node, Set<() => void>>();

/** A resized viewport is applied once after the owning panel has restored its authored pose. */
export function holdTransitionLayout(root: Node, scope: ScopeContract): void {
    const waiters = new Set<() => void>();
    frozenRoots.set(root, waiters);
    scope.onDispose(() => {
        if (frozenRoots.get(root) === waiters) frozenRoots.delete(root);
        for (const notify of waiters) notify();
        waiters.clear();
    });
}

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
            const pending = frozenRoots.get(parent);
            if (pending) {
                held = pending;
                pending.add(invalidate);
                return;
            }
        }
        if (!container || isValid(container, true)) layout();
    };
    const invalidate = viewportInvalidator(
        scope,
        (flush) => {
            director.once(Director.EVENT_BEFORE_DRAW, flush);
            return () => director.off(Director.EVENT_BEFORE_DRAW, flush);
        },
        apply,
    );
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
