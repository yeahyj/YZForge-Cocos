import type { OpenResult, PopupQueueOptions, ViewKey } from '../contracts';
import { ForgeError } from '../core/errors';
import type { QueuedPopupTask } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import { open } from './window-opening';

export class PopupQueue<TNode extends RuntimeNode> {
    private readonly tasks: QueuedPopupTask[] = [];
    private nextSeq = 0;
    private pumping = false;
    constructor(private readonly stack: WindowStackState<TNode>) {}
    get size(): number {
        return this.tasks.length;
    }
    dispose(): void {
        for (const task of this.tasks.splice(0)) {
            task.detachOwner();
            task.resolve({ status: 'cancelled' });
        }
    }
    enqueue<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>> {
        if (this.stack.disposed) {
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
                seq: ++this.nextSeq,
                priority: options?.priority ?? 0,
                key: key as unknown as ViewKey<unknown, unknown, 'popup'>,
                params,
                owner: options?.owner,
                resolve: resolve as (res: OpenResult<unknown>) => void,
                cancelled: false,
                detachOwner: () => {},
            };

            if (options?.owner) {
                task.detachOwner = options.owner.onDispose(() => {
                    if (task.cancelled) return;
                    task.cancelled = true;
                    const idx = this.tasks.indexOf(task);
                    if (idx >= 0) {
                        this.tasks.splice(idx, 1);
                        this.stack.publishStack();
                        task.resolve(Object.freeze({ status: 'cancelled' }));
                    }
                });
            }

            // Insert sorted by descending priority, then ascending FIFO sequence
            let insertAt = this.tasks.length;
            for (let i = 0; i < this.tasks.length; i++) {
                const cur = this.tasks[i];
                if (task.priority > cur.priority || (task.priority === cur.priority && task.seq < cur.seq)) {
                    insertAt = i;
                    break;
                }
            }
            this.tasks.splice(insertAt, 0, task);
            this.stack.publishStack();
            void this.pump();
        });
    }

    async pump(): Promise<void> {
        if (this.pumping || this.stack.disposed) return;
        if (this.stack.popupStack.length > 0 || this.tasks.length === 0) return;

        this.pumping = true;
        try {
            while (!this.stack.disposed && this.stack.popupStack.length === 0 && this.tasks.length > 0) {
                const next = this.tasks.shift()!;
                next.detachOwner();
                this.stack.publishStack();
                if (next.cancelled || next.owner?.disposed) {
                    next.resolve(Object.freeze({ status: 'cancelled' }));
                    continue;
                }
                const res = await open(
                    this.stack,
                    next.key,
                    next.params,
                    next.owner ? { owner: next.owner } : undefined,
                );
                next.resolve(res);
            }
        } finally {
            this.pumping = false;
        }
    }
}
