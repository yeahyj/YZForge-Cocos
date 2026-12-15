import type { ManagedViewInstance, OpenResult, ViewKey } from '../contracts';
import { foregroundDeadline } from '../core/clock.ts';
import type { ActiveViewRecord } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';

/** 按指定层或默认的弹窗、页面顺序取消顶层窗口并等待关闭。 */
export async function closeTop<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
    targetLayer?: 'popup' | 'page',
): Promise<boolean> {
    if (stack.disposed) return false;

    if (!targetLayer) {
        // Loading overlay blocks system back while active; guide/toast do not intercept unless popup/page checked
        const loadingOverlay = stack.overlayList.find(
            (o) => o.descriptor.overlayKind === 'loading' && o.state !== 'closing',
        );
        if (loadingOverlay) {
            return false;
        }
    }

    const cancelPreparing = (layer: 'page' | 'popup', after = 0) => {
        const latest = Array.from(stack.preparing.values())
            .reverse()
            .find((request) => request.entry.layer === layer && request.entry.instanceId > after);
        if (latest) stack.cleanup(() => latest.scope.dispose());
        return Boolean(latest);
    };
    if (!targetLayer || targetLayer === 'popup') {
        const topPopup = stack.popupStack[stack.popupStack.length - 1];
        if (cancelPreparing('popup', topPopup?.instanceId)) return true;
        if (topPopup) {
            if (topPopup.state !== 'closing') {
                await beginTwoPhaseClose(stack, topPopup, Object.freeze({ status: 'cancelled' }));
                return true;
            }
            // Idempotent shared wait if top popup is already closing!
            await topPopup.closingPromise;
            return true;
        }
        if (targetLayer === 'popup') return false;
    }

    if ((stack.pageStack.length > 0 || targetLayer === 'page') && cancelPreparing('page')) return true;
    if (stack.pageStack.length > 1 || targetLayer === 'page') {
        const topPage = stack.pageStack[stack.pageStack.length - 1];
        if (topPage) {
            if (topPage.state !== 'closing') {
                await beginTwoPhaseClose(stack, topPage, Object.freeze({ status: 'cancelled' }));
            } else {
                await topPage.closingPromise;
            }
            return true;
        }
    }
    return false;
}

/** 按视图键查找并取消匹配的窗口，返回是否处理了关闭。 */
export async function closeView<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
): Promise<boolean> {
    const pending = Array.from(stack.preparing.values())
        .reverse()
        .find((request) => request.entry.viewId === key.id);
    if (pending) {
        stack.cleanup(() => pending.scope.dispose());
        return true;
    }
    const all = stack.allActiveRecords();
    for (let i = all.length - 1; i >= 0; i--) {
        if (all[i].descriptor.key.id === key.id) {
            await beginTwoPhaseClose(stack, all[i], Object.freeze({ status: 'cancelled' }));
            return true;
        }
    }
    return false;
}

/** 先结束交互作用域，再等待退场或超时，最后回收实例并向打开方返回结果。 */
export function beginTwoPhaseClose<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    record: ActiveViewRecord<P, R, TNode>,
    result: OpenResult<R>,
    forceImmediate = false,
): Promise<void> {
    if (record.closingPromise !== null) {
        if (forceImmediate) {
            record.forceAbortExit?.();
        }
        return record.closingPromise;
    }

    const timing = stack.opts.telemetry?.begin('ui.release', record.descriptor.key.id);
    let resolveClosing!: () => void;
    const closingPromise = new Promise<void>((resolve) => {
        resolveClosing = resolve;
    });
    record.closingPromise = closingPromise;
    record.settledResult = result;
    stack.markClosing(record);

    const fail = (error: unknown) => {
        if (record.settledResult?.status !== 'failed') record.settledResult = { status: 'failed', error };
        stack.report(error);
    };
    const attempt = (operation: () => void) => {
        try {
            operation();
        } catch (error) {
            fail(error);
        }
    };
    const host = stack.opts.host;
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        record.forceAbortExit = null;
        record.timestamps.disposedAtMs = stack.opts.clock.deviceNowMs();
        attempt(() => {
            if (!host.isDestroyed(record.node)) host.setActive(record.node, false);
        });
        // The exit animation, deadline and all per-open leases belong to this scope.
        attempt(() => record.visualScope.dispose());
        attempt(() => stack.removeFromLayer(record as unknown as ActiveViewRecord<unknown, unknown, TNode>));
        attempt(() => {
            if (record.blockerNode && !host.isDestroyed(record.blockerNode)) host.destroyNode(record.blockerNode);
        });

        attempt(() => stack.updateInput());
        const id = record.descriptor.key.id;
        let pooled = false;
        if (
            !stack.disposed &&
            !forceImmediate &&
            record.settledResult?.status !== 'failed' &&
            stack.descriptors.get(id) === record.registration &&
            record.cachePolicy === 'keepOne' &&
            !host.isDestroyed(record.node)
        ) {
            attempt(() => {
                host.removeFromParent(record.node);
                record.view.onResetForPool?.();
                if (stack.disposed || stack.descriptors.get(id) !== record.registration) return;
                const previous = stack.idlePool.get(id);
                if (previous) {
                    stack.idlePool.delete(id);
                    try {
                        if (!host.isDestroyed(previous.node)) host.destroyNode(previous.node);
                    } finally {
                        previous.shellScope.dispose();
                    }
                }
                if (stack.disposed || stack.descriptors.get(id) !== record.registration) return;
                stack.idlePool.set(id, {
                    viewId: id,
                    node: record.node,
                    view: record.view as ManagedViewInstance<unknown, unknown, TNode>,
                    shellScope: record.shellScope,
                    generation: record.generation,
                });
                pooled = true;
            });
        }
        if (!pooled) {
            attempt(() => {
                if (!host.isDestroyed(record.node)) host.destroyNode(record.node);
            });
            attempt(() => record.shellScope.dispose());
        }
        attempt(() => stack.publishStack());
        timing?.cache(pooled ? 'pooled' : null);
        timing?.stage('release');
        timing?.end(
            record.settledResult?.status === 'failed'
                ? 'failed'
                : record.settledResult?.status === 'cancelled'
                  ? 'cancelled'
                  : 'ok',
        );
        record.resolveOpen(record.settledResult!);
        resolveClosing();
        if (record.descriptor.key.layer === 'popup') void stack.popupQueue.pump();
    };

    // Owner or manager disposal can re-enter while the business scope is tearing down.
    record.forceAbortExit = () => {
        forceImmediate = true;
        finish();
    };
    attempt(() => {
        if (!host.isDestroyed(record.node)) host.setInputBlocked(record.node, true);
    });
    attempt(() => record.businessScope.dispose());
    if (finished) return closingPromise;
    attempt(() => stack.publishStack());
    if (
        forceImmediate ||
        stack.disposed ||
        record.settledResult.status === 'failed' ||
        !record.view.playExitTransition
    ) {
        finish();
    } else {
        const abort = (error: unknown) => {
            if (finished) return;
            fail(error);
            finish();
        };
        try {
            const exitScope = record.visualScope.child('exit-transition');
            const timeout = record.descriptor.exitTimeoutMs ?? stack.defaultExitTimeoutMs;
            foregroundDeadline(stack.opts.clock, timeout, finish, exitScope);
            // A zero foreground deadline completes synchronously.
            if (!finished) {
                const transition = record.view.playExitTransition(exitScope);
                if (transition) void transition.then(finish, abort);
                else finish();
            }
        } catch (error) {
            abort(error);
        }
    }
    return closingPromise;
}

/** 停止接受新窗口，取消队列和进行中的打开请求，关闭已挂载窗口并清理缓存。 */
export function dispose<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): void {
    if (stack.disposed) return;
    stack.disposed = true;
    stack.cleanup(stack.detachLowMemory);

    stack.popupQueue.dispose();

    for (const rec of stack.allActiveRecords()) {
        void beginTwoPhaseClose(stack, rec, Object.freeze({ status: 'cancelled' }), true);
    }

    stack.purgeIdlePool();
    stack.cleanup(() => stack.rootScope.dispose());
    for (const root of Object.values<TNode>(stack.layerRoots)) stack.cleanup(() => stack.opts.host.destroyNode(root));
    stack.descriptors.clear();
    stack.bundles.dispose();
    stack.publishStack(true);
}
