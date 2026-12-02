import type { ScopeContract } from '../contracts';

export type QueueLayout = (flush: () => void) => () => void;

/** An invalidation schedules at most one frame and stays dormant after the last change. */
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
        if (!scope.disposed && !running && !cancel) cancel = queue(flush);
    };
}
