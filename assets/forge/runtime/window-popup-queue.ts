import type {
    OpenResult,
    PopupQueueOptions,
    PopupStep,
    PopupValues,
    SequenceOptions,
    ScopeContract,
    ViewKey,
} from '../contracts';
import { ForgeError } from '../core/errors.ts';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import { openInternal } from './window-opening.ts';

import { popupStep } from '../core/contracts-assets-ui.ts';
export { popupStep, type PopupStep, type PopupValues, type SequenceOptions } from '../core/contracts-assets-ui.ts';

interface QueuedPopupTask {
    readonly priority: number;
    readonly steps: readonly PopupStep[];
    readonly values: unknown[];
    readonly owner?: ScopeContract;
    readonly resolve: (result: OpenResult<unknown>) => void;
    detachOwner: () => void;
}

/** 在同一窗口栈中协调单个弹窗和弹窗序列。 */
export class PopupQueue<TNode extends RuntimeNode> {
    private readonly tasks: QueuedPopupTask[] = [];
    private readonly groups = new Map<string, QueuedPopupTask>();
    private pumping = false;
    /** 使用同一个窗口栈协调排队及正在显示的弹窗。 */
    constructor(private readonly stack: WindowStackState<TNode>) {}
    /** 尚在队列中等待的请求数，一组序列计为一次请求。 */
    get size(): number {
        return this.tasks.length;
    }
    /** 取消全部等待中的请求，并通知打开方。 */
    dispose(): void {
        for (const task of this.tasks.splice(0)) task.resolve({ status: 'cancelled' });
        this.groups.clear();
    }

    /** 按优先级和顺序登记请求，返回单个弹窗的最终结果。 */
    async enqueue<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>> {
        const step = popupStep(key, params);
        const result = await this.sequence([step], options);
        return result.status === 'completed' ? { status: 'completed', value: result.value[0] } : result;
    }

    /** 先按优先级选中序列，首个步骤开始后，后续步骤优先于新入队的请求。 */
    sequence<const S extends readonly PopupStep[]>(
        steps: S,
        options?: SequenceOptions,
    ): Promise<OpenResult<PopupValues<S>>> {
        if (this.stack.disposed) {
            return Promise.resolve({
                status: 'failed',
                error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
            });
        }
        const owner = options?.owner;
        const group = options?.exclusiveGroup;
        if (owner?.disposed || (group !== undefined && this.groups.has(group))) {
            return Promise.resolve({ status: 'cancelled' });
        }
        if (!steps.length) return Promise.resolve({ status: 'completed', value: [] as unknown as PopupValues<S> });

        return new Promise((resolve) => {
            const releaseGroup = () => {
                if (group !== undefined && this.groups.get(group) === task) this.groups.delete(group);
            };
            const task: QueuedPopupTask = {
                priority: options?.priority ?? 0,
                steps: steps.slice(),
                values: [],
                owner,
                resolve(result) {
                    task.detachOwner();
                    releaseGroup();
                    resolve(result as OpenResult<PopupValues<S>>);
                },
                detachOwner: () => {},
            };
            if (owner) {
                task.detachOwner = owner.onDispose(() => {
                    releaseGroup();
                    const idx = this.tasks.indexOf(task);
                    if (idx >= 0) {
                        this.tasks.splice(idx, 1);
                        this.stack.publishStack();
                        task.resolve({ status: 'cancelled' });
                    }
                });
            }
            if (group !== undefined) this.groups.set(group, task);

            // 首项若为已启动的序列则保留，其他项二分定位同优先级区间的右边界。
            let lo = this.tasks[0]?.values.length ? 1 : 0,
                hi = this.tasks.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (this.tasks[mid].priority < task.priority) hi = mid;
                else lo = mid + 1;
            }
            this.tasks.splice(lo, 0, task);
            this.stack.publishStack();
            void this.pump();
        });
    }

    private get canOpen(): boolean {
        if (this.stack.disposed || this.stack.popupStack.length || !this.tasks.length) return false;
        for (const request of this.stack.preparing.values()) if (request.entry.layer === 'popup') return false;
        return true;
    }

    /** 当前允许显示时，逐个取出有效请求并在关闭后继续处理。 */
    async pump(): Promise<void> {
        if (this.pumping || !this.canOpen) return;

        this.pumping = true;
        try {
            while (this.canOpen) {
                const next = this.tasks.shift()!;
                const step = next.steps[next.values.length];
                let result: OpenResult<unknown>;
                try {
                    result = await openInternal(this.stack, step.key, step.params as never, { owner: next.owner });
                } catch (error) {
                    result = { status: 'failed', error };
                }
                if (result.status !== 'completed') {
                    next.resolve(result);
                    continue;
                }
                next.values.push(result.value);
                if (next.values.length === next.steps.length) {
                    next.resolve({ status: 'completed', value: next.values });
                } else if (next.owner?.disposed || this.stack.disposed) {
                    next.resolve({ status: 'cancelled' });
                } else {
                    this.tasks.unshift(next);
                    if (!this.canOpen) this.stack.publishStack();
                }
            }
        } finally {
            this.pumping = false;
        }
    }
}
