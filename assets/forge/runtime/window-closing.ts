import type { ManagedViewInstance, OpenResult, ViewKey } from '../contracts';
import { foregroundDeadline } from '../core/clock';
import type { ActiveViewRecord } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import * as windowLayers from './window-layers';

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

    if (!targetLayer || targetLayer === 'popup') {
        for (let i = stack.popupStack.length - 1; i >= 0; i--) {
            const topPopup = stack.popupStack[i];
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

export async function closeView<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
): Promise<boolean> {
    const all = windowLayers.allActiveRecords(stack);
    for (let i = all.length - 1; i >= 0; i--) {
        if (all[i].descriptor.key.id === key.id) {
            await beginTwoPhaseClose(stack, all[i], Object.freeze({ status: 'cancelled' }));
            return true;
        }
    }
    return false;
}

/**
 * Strict Two-Phase Close:
 * - Phase 1 (synchronous in calling frame): locks result, blocks view input, keeps modal scrim blocking
 *   lower layers, and synchronously disposes `businessScope` while keeping `node` & `visualScope` alive!
 * - Phase 2 (after exit transition or force-abort): hides node, disposes `visualScope`, parks into
 *   `keepOne` pool or destroys node + `shellScope`, updates stack, and pumps popup queue!
 */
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
    record.state = 'closing';
    record.inputLocked = true;
    record.timestamps.closingAtMs = stack.opts.clock.deviceNowMs();

    const fail = (error: unknown) => {
        if (record.settledResult?.status !== 'failed') record.settledResult = { status: 'failed', error };
        try {
            stack.opts.onError?.(error);
        } catch {
            // An error reporter must not strand a window or its resources.
        }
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
        attempt(() =>
            windowLayers.removeFromLayer(stack, record as unknown as ActiveViewRecord<unknown, unknown, TNode>),
        );
        attempt(() => {
            if (record.blockerNode && !host.isDestroyed(record.blockerNode)) host.destroyNode(record.blockerNode);
        });

        const id = record.descriptor.key.id;
        let pooled = false;
        if (
            !stack.disposed &&
            !forceImmediate &&
            record.settledResult?.status !== 'failed' &&
            record.cachePolicy === 'keepOne' &&
            !host.isDestroyed(record.node)
        ) {
            attempt(() => {
                host.removeFromParent(record.node);
                record.view.onResetForPool?.();
                const previous = stack.idlePool.get(id);
                if (previous) {
                    stack.idlePool.delete(id);
                    try {
                        if (!host.isDestroyed(previous.node)) host.destroyNode(previous.node);
                    } finally {
                        previous.shellScope.dispose();
                    }
                }
                if (stack.disposed) return;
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
        attempt(() => windowLayers.publishStack(stack));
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
        if (record.descriptor.key.layer === 'popup') stack.onPopupClosed();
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
    attempt(() => windowLayers.publishStack(stack));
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

export function dispose<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): void {
    if (stack.disposed) return;
    stack.disposed = true;
    stack.detachLowMemory();

    const queued = stack.popupQueue.splice(0, stack.popupQueue.length);
    for (let i = 0; i < queued.length; i++) {
        queued[i].detachOwner();
        queued[i].resolve(Object.freeze({ status: 'cancelled' }));
    }

    for (const rec of windowLayers.allActiveRecords(stack)) {
        void beginTwoPhaseClose(stack, rec, Object.freeze({ status: 'cancelled' }), true);
    }

    windowLayers.purgeIdlePool(stack);
    stack.rootScope.dispose();
}
