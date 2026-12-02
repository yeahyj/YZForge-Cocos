import type {
    ManagedViewInstance,
    OpenOptions,
    OpenResult,
    UILayer,
    ViewCachePolicy,
    ViewDescriptor,
    ViewKey,
    ViewSessionHandle,
    OpenArgs,
} from '../contracts';
import { ForgeError } from '../core/errors';
import { Scope } from '../core/scope';
import type { TimingSample } from './telemetry';
import type { ActiveViewRecord } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import * as windowRegistration from './window-registration';
import * as windowLayers from './window-layers';
import * as windowClosing from './window-closing';
import { OVERLAY_ORDER } from './ui-manager-options';

export async function openMeasured<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    params: P,
    options?: OpenOptions,
    timing?: TimingSample,
): Promise<OpenResult<R>> {
    if (stack.disposed) {
        return Object.freeze({
            status: 'failed',
            error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
        });
    }
    if (options?.owner?.disposed) {
        return Object.freeze({ status: 'cancelled' });
    }

    let rawDesc = stack.descriptors.get(key.id);
    timing?.cache(rawDesc ? 'warm' : 'cold');
    if (!rawDesc) {
        const lazyBundle = windowRegistration.findBundleLoader(stack, key.id);
        if (lazyBundle) {
            let loadTask = stack.inFlightBundleLoads.get(lazyBundle.prefix);
            if (loadTask) timing?.cache('joined');
            if (!loadTask) {
                loadTask = lazyBundle.loader().finally(() => {
                    stack.inFlightBundleLoads.delete(lazyBundle.prefix);
                });
                stack.inFlightBundleLoads.set(lazyBundle.prefix, loadTask);
            }
            try {
                await loadTask;
            } catch (error) {
                if (options?.owner?.disposed || stack.disposed) {
                    return Object.freeze({ status: 'cancelled' });
                }
                stack.opts.onError?.(error);
                return Object.freeze({ status: 'failed', error });
            }
            if (options?.owner?.disposed || stack.disposed) {
                return Object.freeze({ status: 'cancelled' });
            }
            rawDesc = stack.descriptors.get(key.id);
        }
    }
    if (!rawDesc) {
        const err = new ForgeError('FORGE_UI_VIEW_NOT_REGISTERED', `View "${key.id}" is not registered`);
        stack.opts.onError?.(err);
        return Object.freeze({ status: 'failed', error: err });
    }
    timing?.stage('code');
    if (rawDesc.key.layer !== key.layer) {
        const err = new ForgeError(
            'FORGE_UI_LAYER_MISMATCH',
            `ViewKey "${key.id}" declared layer "${key.layer}" but registered as "${rawDesc.key.layer}"`,
        );
        stack.opts.onError?.(err);
        return Object.freeze({ status: 'failed', error: err });
    }

    const descriptor = rawDesc as unknown as ViewDescriptor<P, R, UILayer, TNode>;
    const requestedAtMs = stack.opts.clock.deviceNowMs();
    if (descriptor.prepare) {
        const owner = options?.owner ?? stack.rootScope;
        try {
            const task = descriptor.prepare(owner);
            if (task) await owner.guardAsync(task, undefined, 'prepare:' + key.id);
        } catch (error) {
            if (owner.disposed || stack.disposed) return Object.freeze({ status: 'cancelled' });
            stack.opts.onError?.(error);
            return Object.freeze({ status: 'failed', error });
        }
        if (owner.disposed || stack.disposed) return Object.freeze({ status: 'cancelled' });
    }
    timing?.stage('prepare');
    const cachePolicy: ViewCachePolicy = descriptor.cachePolicy ?? 'none';

    // Check `keepOne` idle pool first!
    let shellScope: Scope;
    let visualScope: Scope;
    let viewInstance: ManagedViewInstance<P, R, TNode>;
    let viewNode: TNode;
    let generation: number;

    const pooled = stack.idlePool.get(key.id);
    if (pooled && !stack.opts.host.isDestroyed(pooled.node)) {
        timing?.cache('pooled');
        stack.idlePool.delete(key.id);
        shellScope = pooled.shellScope;
        generation = ++pooled.generation;
        visualScope = shellScope.child(`visual:g${generation}`);
        viewInstance = pooled.view as ManagedViewInstance<P, R, TNode>;
        viewNode = pooled.node;
    } else {
        if (pooled) {
            stack.idlePool.delete(key.id);
            pooled.shellScope.dispose();
        }
        generation = 1;
        shellScope = stack.rootScope.child(`shell:${key.id}:${stack.nextInstanceId + 1}`);
        visualScope = shellScope.child(`visual:g${generation}`);

        // Async preparation phase (Prefab + preloadAssets) guarded against caller `owner` cancellation!
        let callerAbortedDuringPrep = false;
        const offCallerPrep = options?.owner
            ? options.owner.onDispose(() => {
                  callerAbortedDuringPrep = true;
                  shellScope.dispose();
              })
            : () => {};

        let prefabAsset: unknown = undefined;
        try {
            if (descriptor.prefab) {
                const syncPrefab = stack.opts.assets.acquireSync(descriptor.prefab, shellScope);
                if (syncPrefab !== undefined) {
                    prefabAsset = syncPrefab.asset;
                } else {
                    const lease = await stack.opts.assets.acquire(descriptor.prefab, shellScope);
                    prefabAsset = lease.asset;
                }
            }
            if (descriptor.preloadAssets && descriptor.preloadAssets.length > 0) {
                await stack.opts.assets.preload(descriptor.preloadAssets, visualScope);
            }
        } catch (error) {
            offCallerPrep();
            shellScope.dispose();
            if (callerAbortedDuringPrep || options?.owner?.disposed) {
                return Object.freeze({ status: 'cancelled' });
            }
            stack.opts.onError?.(error);
            return Object.freeze({ status: 'failed', error });
        }
        offCallerPrep();

        if (callerAbortedDuringPrep || options?.owner?.disposed || stack.disposed) {
            shellScope.dispose();
            return Object.freeze({ status: 'cancelled' });
        }

        try {
            viewInstance = descriptor.createView(prefabAsset, visualScope);
            viewNode = viewInstance.node;
        } catch (error) {
            shellScope.dispose();
            stack.opts.onError?.(error);
            return Object.freeze({ status: 'failed', error });
        }
    }

    // Preload any per-open preloadAssets when reusing a pooled instance too
    if (pooled && descriptor.preloadAssets && descriptor.preloadAssets.length > 0) {
        try {
            await stack.opts.assets.preload(descriptor.preloadAssets, visualScope);
        } catch (error) {
            visualScope.dispose();
            shellScope.dispose();
            stack.opts.onError?.(error);
            return Object.freeze({ status: 'failed', error });
        }
    }

    if (options?.owner?.disposed || stack.disposed) {
        visualScope.dispose();
        shellScope.dispose();
        return Object.freeze({ status: 'cancelled' });
    }

    timing?.stage('resources');
    const preparedAtMs = stack.opts.clock.deviceNowMs();
    const instanceId = ++stack.nextInstanceId;
    const businessScope = visualScope.child('business');
    const layer = descriptor.key.layer;
    const isModal =
        descriptor.modal ?? (layer === 'popup' || (layer === 'overlay' && descriptor.overlayKind === 'loading'));

    const layerRoot = stack.layerRoots[layer];
    let blockerNode: TNode | null = null;
    if (isModal) {
        blockerNode = stack.opts.host.createNode(`ModalBlocker_${key.id}_${instanceId}`);
        const rootSize = stack.opts.host.getSize(stack.opts.rootNode);
        stack.opts.host.setSize(blockerNode, rootSize.width, rootSize.height);
        stack.opts.host.setInputBlocked(blockerNode, true);
        stack.opts.host.appendChild(layerRoot, blockerNode);
    }

    stack.opts.host.setInputBlocked(viewNode, true); // Locked during mount/enter transition until interactive!
    stack.opts.host.setActive(viewNode, true);
    stack.opts.host.appendChild(layerRoot, viewNode);

    let resolveOpen!: (res: OpenResult<R>) => void;
    const openPromise = new Promise<OpenResult<R>>((resolve) => {
        resolveOpen = resolve;
    });

    const record: ActiveViewRecord<P, R, TNode> = {
        instanceId,
        generation,
        descriptor,
        node: viewNode,
        blockerNode,
        view: viewInstance,
        shellScope,
        visualScope,
        businessScope,
        modal: isModal,
        cachePolicy,
        state: 'entering',
        inputLocked: true,
        settledResult: null,
        closingPromise: null,
        forceAbortExit: null,
        resolveOpen,
        openPromise,
        timestamps: {
            requestedAtMs,
            preparedAtMs,
        },
    };

    insertIntoLayer(stack, record as unknown as ActiveViewRecord<unknown, unknown, TNode>);

    const session: ViewSessionHandle<P, R> = Object.freeze({
        instanceId,
        params,
        scope: businessScope,
        visualScope,
        isInputLocked: () => record.inputLocked,
        finish: (...finishArgs: [R] extends [void] ? [result?: R] : [result: R]): Promise<void> => {
            const val = finishArgs[0] as R;
            return windowClosing.beginTwoPhaseClose(stack, record, Object.freeze({ status: 'completed', value: val }));
        },
        cancel: (): Promise<void> => {
            return windowClosing.beginTwoPhaseClose(stack, record, Object.freeze({ status: 'cancelled' }));
        },
    });

    // Tie caller `owner` disposal to force-closing this view!
    const detachOwner = options?.owner
        ? options.owner.onDispose(() => {
              if (record.closingPromise !== null) {
                  record.forceAbortExit?.();
              } else {
                  void windowClosing.beginTwoPhaseClose(stack, record, Object.freeze({ status: 'cancelled' }), true);
              }
          })
        : () => {};
    visualScope.onDispose(detachOwner);

    try {
        viewInstance.onMount(session);
        timing?.stage('mount');
        record.timestamps.mountedAtMs = stack.opts.clock.deviceNowMs();
        windowLayers.publishStack(stack);

        if (viewInstance.playEnterTransition && record.state === 'entering') {
            const enterScope = businessScope.child('enter-transition');
            try {
                await viewInstance.playEnterTransition(enterScope);
            } finally {
                if (!enterScope.disposed) enterScope.dispose();
            }
        }

        // Hand over interactive input ONLY if close wasn't already requested during mount/enter!
        if (record.state === 'entering' && !businessScope.disposed) {
            record.state = 'active';
            record.inputLocked = false;
            stack.opts.host.setInputBlocked(viewNode, false);
            timing?.stage('interactive');
            timing?.end('ok');
            record.timestamps.interactiveAtMs = stack.opts.clock.deviceNowMs();
            windowLayers.publishStack(stack);
        }
    } catch (error) {
        stack.opts.onError?.(error);
        await windowClosing.beginTwoPhaseClose(stack, record, Object.freeze({ status: 'failed', error }), true);
    }

    return openPromise;
}

export function open<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    ...args: OpenArgs<P>
): Promise<OpenResult<R>> {
    return openInternal(stack, key, args[0] as P, args[1] as OpenOptions | undefined);
}

export function openInternal<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    params: P,
    options?: OpenOptions,
): Promise<OpenResult<R>> {
    const timing = stack.opts.telemetry?.begin('ui.open', key.id);
    if (!timing) return openMeasured(stack, key, params, options);
    return openMeasured(stack, key, params, options, timing).then(
        (result) => {
            timing.end(result.status === 'failed' ? 'failed' : 'cancelled');
            return result;
        },
        (error) => {
            timing.end('failed');
            throw error;
        },
    );
}

export function insertIntoLayer<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
    record: ActiveViewRecord<unknown, unknown, TNode>,
): void {
    const layer = record.descriptor.key.layer;
    if (layer === 'scene') {
        const prevScene = stack.activeScene;
        stack.activeScene = record;
        if (prevScene && prevScene.state !== 'closing') {
            void windowClosing.beginTwoPhaseClose(stack, prevScene, Object.freeze({ status: 'cancelled' }), true);
        }
        return;
    }

    if (layer === 'page') {
        const prevTop = stack.pageStack[stack.pageStack.length - 1];
        if (prevTop && (prevTop.state === 'active' || prevTop.state === 'entering')) {
            prevTop.state = 'suspended';
            prevTop.inputLocked = true;
            stack.opts.host.setInputBlocked(prevTop.node, true);
            stack.opts.host.setActive(prevTop.node, false);
            prevTop.view.onSuspend?.();
        }
        stack.pageStack.push(record);
        return;
    }

    if (layer === 'popup') {
        const prevPopup = stack.popupStack[stack.popupStack.length - 1];
        if (prevPopup && record.modal) {
            prevPopup.inputLocked = true;
            stack.opts.host.setInputBlocked(prevPopup.node, true);
        }
        stack.popupStack.push(record);
        return;
    }

    // Overlay layer sorted by `guide (10) < toast (20) < loading (30)`
    stack.overlayList.push(record);
    stack.overlayList.sort((a, b) => {
        const rankA = OVERLAY_ORDER[a.descriptor.overlayKind ?? 'toast'];
        const rankB = OVERLAY_ORDER[b.descriptor.overlayKind ?? 'toast'];
        return rankA - rankB || a.instanceId - b.instanceId;
    });
    let siblingCursor = 0;
    for (let i = 0; i < stack.overlayList.length; i++) {
        const item = stack.overlayList[i];
        if (item.blockerNode) {
            stack.opts.host.setSiblingIndex(item.blockerNode, siblingCursor++);
        }
        stack.opts.host.setSiblingIndex(item.node, siblingCursor++);
    }
}
