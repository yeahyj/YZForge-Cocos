import type { UIStackEntrySnapshot, UIStackSnapshot } from '../contracts';
import type { ActiveViewRecord } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';

export function removeFromLayer<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
    record: ActiveViewRecord<unknown, unknown, TNode>,
): void {
    const layer = record.descriptor.key.layer;
    if (layer === 'scene') {
        if (stack.activeScene === record) {
            stack.activeScene = null;
        }
        return;
    }

    if (layer === 'page') {
        const idx = stack.pageStack.indexOf(record);
        if (idx >= 0) stack.pageStack.splice(idx, 1);
        const newTop = stack.pageStack[stack.pageStack.length - 1];
        if (newTop && newTop.state === 'suspended') {
            newTop.state = 'active';
            newTop.inputLocked = false;
            stack.opts.host.setActive(newTop.node, true);
            stack.opts.host.setInputBlocked(newTop.node, false);
            newTop.view.onResume?.();
        }
        return;
    }

    if (layer === 'popup') {
        const idx = stack.popupStack.indexOf(record);
        if (idx >= 0) stack.popupStack.splice(idx, 1);
        const topPopup = stack.popupStack[stack.popupStack.length - 1];
        if (topPopup && topPopup.state === 'active') {
            topPopup.inputLocked = false;
            stack.opts.host.setInputBlocked(topPopup.node, false);
        }
        return;
    }

    const idx = stack.overlayList.indexOf(record);
    if (idx >= 0) stack.overlayList.splice(idx, 1);
}

export function purgeIdlePool<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): number {
    const count = stack.idlePool.size;
    for (const entry of Array.from(stack.idlePool.values())) {
        if (!stack.opts.host.isDestroyed(entry.node)) {
            stack.opts.host.destroyNode(entry.node);
        }
        entry.shellScope.dispose();
    }
    stack.idlePool.clear();
    publishStack(stack);
    return count;
}

export function allActiveRecords<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
): Array<ActiveViewRecord<unknown, unknown, TNode>> {
    const list: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];
    if (stack.activeScene) list.push(stack.activeScene);
    for (let i = 0; i < stack.pageStack.length; i++) list.push(stack.pageStack[i]);
    for (let i = 0; i < stack.popupStack.length; i++) list.push(stack.popupStack[i]);
    for (let i = 0; i < stack.overlayList.length; i++) list.push(stack.overlayList[i]);
    return list;
}

export function toEntrySnapshot<TNode extends RuntimeNode>(
    rec: ActiveViewRecord<unknown, unknown, TNode>,
): UIStackEntrySnapshot {
    return Object.freeze({
        instanceId: rec.instanceId,
        viewId: rec.descriptor.key.id,
        layer: rec.descriptor.key.layer,
        ...(rec.descriptor.overlayKind ? { overlayKind: rec.descriptor.overlayKind } : {}),
        state: rec.state,
        inputLocked: rec.inputLocked,
        modal: rec.modal,
        timestamps: Object.freeze({ ...rec.timestamps }),
    });
}

export function buildSnapshot<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): UIStackSnapshot {
    return Object.freeze({
        scene: stack.activeScene ? toEntrySnapshot(stack.activeScene) : null,
        pages: Object.freeze(stack.pageStack.map((r) => toEntrySnapshot(r))),
        popups: Object.freeze(stack.popupStack.map((r) => toEntrySnapshot(r))),
        overlays: Object.freeze(stack.overlayList.map((r) => toEntrySnapshot(r))),
        queuedPopups: stack.popupQueue.length,
        pooledViews: Object.freeze(Array.from(stack.idlePool.keys())),
    });
}

export function publishStack<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): void {
    if (!stack.disposed) {
        stack.stackSig.set(buildSnapshot(stack));
    }
}

export function inspect<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): UIStackSnapshot {
    const snapshot = buildSnapshot(stack);
    return stack.opts.telemetry?.enabled
        ? Object.freeze({ ...snapshot, timings: stack.opts.telemetry.inspect('ui') })
        : snapshot;
}
