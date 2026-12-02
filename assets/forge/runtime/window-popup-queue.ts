import type { OpenArgs, OpenOptions, OpenResult, PopupQueueOptions, ViewKey } from '../contracts';
import { ForgeError } from '../core/errors';
import { Scope } from '../core/scope';
import type { QueuedPopupTask } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import * as windowLayers from './window-layers';
import * as windowOpening from './window-opening';

export async function modal<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    ...args: OpenArgs<P>
): Promise<R | undefined> {
    const result = await windowOpening.openInternal(stack, key, args[0] as P, args[1] as OpenOptions | undefined);
    if (result.status === 'completed') {
        return result.value;
    }
    return undefined;
}

export function enqueuePopup<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R, 'popup'>,
    params: P,
    options?: PopupQueueOptions,
): Promise<OpenResult<R>> {
    if (stack.disposed) {
        return Promise.resolve(
            Object.freeze({
                status: 'failed',
                error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
            }),
        );
    }
    if (options?.owner?.disposed) {
        return Promise.resolve(Object.freeze({ status: 'cancelled' }));
    }

    return new Promise<OpenResult<R>>((resolve) => {
        const task: QueuedPopupTask = {
            seq: ++stack.nextQueueSeq,
            priority: options?.priority ?? 0,
            key: key as unknown as ViewKey<unknown, unknown, 'popup'>,
            params,
            owner: options?.owner as Scope | undefined,
            resolve: resolve as (res: OpenResult<unknown>) => void,
            cancelled: false,
            detachOwner: () => {},
        };

        if (options?.owner) {
            task.detachOwner = options.owner.onDispose(() => {
                if (task.cancelled) return;
                task.cancelled = true;
                const idx = stack.popupQueue.indexOf(task);
                if (idx >= 0) {
                    stack.popupQueue.splice(idx, 1);
                    windowLayers.publishStack(stack);
                    task.resolve(Object.freeze({ status: 'cancelled' }));
                }
            });
        }

        // Insert sorted by descending priority, then ascending FIFO sequence
        let insertAt = stack.popupQueue.length;
        for (let i = 0; i < stack.popupQueue.length; i++) {
            const cur = stack.popupQueue[i];
            if (task.priority > cur.priority || (task.priority === cur.priority && task.seq < cur.seq)) {
                insertAt = i;
                break;
            }
        }
        stack.popupQueue.splice(insertAt, 0, task);
        windowLayers.publishStack(stack);
        void pumpPopupQueue(stack);
    });
}

export async function pumpPopupQueue<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): Promise<void> {
    if (stack.pumpingQueue || stack.disposed) return;
    if (stack.popupStack.length > 0 || stack.popupQueue.length === 0) return;

    stack.pumpingQueue = true;
    try {
        while (!stack.disposed && stack.popupStack.length === 0 && stack.popupQueue.length > 0) {
            const next = stack.popupQueue.shift()!;
            next.detachOwner();
            windowLayers.publishStack(stack);
            if (next.cancelled || next.owner?.disposed) {
                next.resolve(Object.freeze({ status: 'cancelled' }));
                continue;
            }
            const res = await windowOpening.open(
                stack,
                next.key,
                next.params,
                next.owner ? { owner: next.owner } : undefined,
            );
            next.resolve(res);
        }
    } finally {
        stack.pumpingQueue = false;
    }
}
