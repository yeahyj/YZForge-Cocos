import type { ScopeContract } from '../contracts';

/** 将布局回调安排到宿主的布局阶段，并返回取消调度的函数。 */
export type QueueLayout = (flush: () => void) => () => void;

/** 返回请求布局刷新的函数，同一帧内的多次调用合并处理。scope 结束时取消待处理刷新。 */
export function viewportInvalidator(scope: ScopeContract, queue: QueueLayout, layout: () => void): () => void {
    let cancel: (() => void) | undefined;
    let running = false;
    const flush = () => {
        cancel = undefined;
        if (scope.disposed) return;
        running = true;
        try {
            layout();
        } finally {
            running = false;
        }
    };
    scope.onDispose(() => {
        cancel?.();
        cancel = undefined;
    });
    return () => {
        if (scope.disposed || running || cancel) return;
        let flushed = false;
        const detach = queue(() => {
            flushed = true;
            flush();
        });
        if (!flushed) {
            if (scope.disposed) detach();
            else cancel = detach;
        }
    };
}
