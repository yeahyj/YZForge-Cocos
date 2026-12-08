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
import { beginTwoPhaseClose } from './window-closing';

async function openMeasured<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    params: P,
    instanceId: number,
    requestedAtMs: number,
    options: OpenOptions,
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
        const lazyBundle = stack.findBundleLoader(key.id);
        if (lazyBundle) {
            let loadTask = stack.inFlightBundleLoads.get(lazyBundle.prefix);
            if (loadTask) timing?.cache('joined');
            if (!loadTask) {
                loadTask = Promise.resolve()
                    .then(lazyBundle.loader)
                    .finally(() => {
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
        const discard = () => {
            if (!stack.opts.host.isDestroyed(viewNode)) stack.opts.host.destroyNode(viewNode);
            shellScope.dispose();
        };
        const detach = options.owner!.onDispose(discard);
        try {
            await stack.opts.assets.preload(descriptor.preloadAssets, visualScope);
        } catch (error) {
            discard();
            if (options.owner?.disposed || stack.disposed) return { status: 'cancelled' };
            stack.opts.onError?.(error);
            return Object.freeze({ status: 'failed', error });
        } finally {
            detach();
        }
    }

    if (options?.owner?.disposed || stack.disposed) {
        if (!stack.opts.host.isDestroyed(viewNode)) stack.opts.host.destroyNode(viewNode);
        shellScope.dispose();
        return Object.freeze({ status: 'cancelled' });
    }

    timing?.stage('resources');
    const preparedAtMs = stack.opts.clock.deviceNowMs();
    const businessScope = visualScope.child('business');
    const layer = descriptor.key.layer;
    const isModal =
        descriptor.modal ?? (layer === 'popup' || (layer === 'overlay' && descriptor.overlayKind === 'loading'));

    const layerRoot = stack.layerRoots[layer];
    let blockerNode: TNode | null = null;
    if (isModal) {
        blockerNode = stack.opts.host.createFullscreenChild(layerRoot, `ModalBlocker_${key.id}_${instanceId}`);
        stack.opts.host.setInputBlocked(blockerNode, true);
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
        entered: false,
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

    const session: ViewSessionHandle<P, R> = Object.freeze({
        instanceId,
        params,
        scope: businessScope,
        visualScope,
        isInputLocked: () => record.inputLocked,
        finish: (...finishArgs: [R] extends [void] ? [result?: R] : [result: R]): Promise<void> => {
            const val = finishArgs[0] as R;
            return beginTwoPhaseClose(stack, record, Object.freeze({ status: 'completed', value: val }));
        },
        cancel: (): Promise<void> => {
            return beginTwoPhaseClose(stack, record, Object.freeze({ status: 'cancelled' }));
        },
    });

    // Tie caller `owner` disposal to force-closing this view!
    const detachOwner = options?.owner
        ? options.owner.onDispose(() => {
              if (record.closingPromise !== null) {
                  record.forceAbortExit?.();
              } else {
                  void beginTwoPhaseClose(stack, record, Object.freeze({ status: 'cancelled' }), true);
              }
          })
        : () => {};
    visualScope.onDispose(detachOwner);

    const mount = async () => {
        const layerRecord = record as unknown as ActiveViewRecord<unknown, unknown, TNode>;
        try {
            stack.insertIntoLayer(layerRecord);
            stack.updateInput();
            if (businessScope.disposed) return;
            viewInstance.onMount(session);

            timing?.stage('mount');
            record.timestamps.mountedAtMs = stack.opts.clock.deviceNowMs();
            stack.publishStack();

            if (viewInstance.playEnterTransition && record.state === 'entering') {
                const enterScope = businessScope.child('enter-transition');
                try {
                    await viewInstance.playEnterTransition(enterScope);
                } finally {
                    if (!enterScope.disposed) enterScope.dispose();
                }
            }

            // Hand over interactive input ONLY if close wasn't already requested during mount/enter!
            if (stack.markEntered(layerRecord)) {
                timing?.stage('interactive');
                timing?.end('ok');
            }
        } catch (error) {
            try {
                stack.opts.onError?.(error);
            } finally {
                await beginTwoPhaseClose(stack, record, Object.freeze({ status: 'failed', error }), true);
            }
        }
    };
    void mount();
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
    if (stack.disposed)
        return Promise.resolve({
            status: 'failed',
            error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
        });
    if (options?.owner?.disposed) return Promise.resolve({ status: 'cancelled' });
    const request = stack.startRequest(key, options?.owner);
    const timing = stack.opts.telemetry?.begin('ui.open', key.id);
    const task = openMeasured(
        stack,
        key,
        params,
        request.id,
        request.requestedAtMs,
        { ...options, owner: request.scope },
        timing,
    );
    return Promise.race([request.cancelled, task])
        .finally(request.finish)
        .then((result) => {
            timing?.end(result.status === 'failed' ? 'failed' : result.status === 'completed' ? 'ok' : 'cancelled');
            return result;
        });
}
