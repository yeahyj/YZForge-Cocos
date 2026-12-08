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
import { ForgeError, assertSyncValue, isPromiseLike } from '../core/errors';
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

    let registration = stack.descriptors.get(key.id);
    timing?.cache(registration ? 'warm' : 'cold');
    if (!registration) {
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
            registration = stack.descriptors.get(key.id);
        }
    }
    if (!registration) {
        const err = new ForgeError('FORGE_UI_VIEW_NOT_REGISTERED', `View "${key.id}" is not registered`);
        stack.opts.onError?.(err);
        return Object.freeze({ status: 'failed', error: err });
    }
    timing?.stage('code');
    if (registration.descriptor.key.layer !== key.layer) {
        const err = new ForgeError(
            'FORGE_UI_LAYER_MISMATCH',
            `ViewKey "${key.id}" declared layer "${key.layer}" but registered as "${registration.descriptor.key.layer}"`,
        );
        stack.opts.onError?.(err);
        return Object.freeze({ status: 'failed', error: err });
    }

    const descriptor = registration.descriptor as unknown as ViewDescriptor<P, R, UILayer, TNode>;
    const request = stack.preparing.get(instanceId);
    if (request) request.registration = registration;
    const owner = options.owner ?? stack.rootScope;
    const cachePolicy: ViewCachePolicy = descriptor.cachePolicy ?? 'none';
    let pooled = stack.idlePool.get(key.id);
    if (pooled) {
        stack.idlePool.delete(key.id);
        if (stack.opts.host.isDestroyed(pooled.node)) {
            pooled.shellScope.dispose();
            pooled = undefined;
        } else timing?.cache('pooled');
    }
    const generation = pooled ? ++pooled.generation : 1;
    const shellScope = pooled?.shellScope ?? stack.rootScope.child('shell:' + key.id + ':' + instanceId);
    const visualScope = shellScope.child('visual:g' + generation);
    let viewInstance: ManagedViewInstance<P, R, TNode> | undefined = pooled?.view as
        ManagedViewInstance<P, R, TNode> | undefined;
    const discard = () => {
        if (viewInstance && !stack.opts.host.isDestroyed(viewInstance.node))
            stack.opts.host.destroyNode(viewInstance.node);
        if (!shellScope.disposed) shellScope.dispose();
    };
    const detach = owner.onDispose(discard);
    const tasks: Promise<unknown>[] = [];
    let data: unknown, prefabAsset: unknown;
    try {
        if (!pooled && descriptor.prefab) {
            const warm = stack.opts.assets.acquireSync(descriptor.prefab, shellScope);
            if (warm) prefabAsset = warm.asset;
            else
                tasks.push(
                    stack.opts.assets.acquire(descriptor.prefab, shellScope).then((lease) => {
                        prefabAsset = lease.asset;
                    }),
                );
        }
        if (descriptor.preloadAssets?.length)
            tasks.push(stack.opts.assets.preload(descriptor.preloadAssets, visualScope));
        const preparation = descriptor.prepare?.(owner, params);
        if (isPromiseLike(preparation))
            tasks.push(
                Promise.resolve(preparation).then((value) => {
                    data = value;
                }),
            );
        else data = preparation;
        if (tasks.length) await owner.guardAsync(Promise.all(tasks), undefined, 'prepare:' + key.id);
        if (owner.disposed || stack.disposed) {
            discard();
            return { status: 'cancelled' };
        }
        timing?.stage('prepare');
        viewInstance ??= descriptor.createView(prefabAsset, visualScope);
    } catch (error) {
        void Promise.allSettled(tasks);
        discard();
        if (owner.disposed || stack.disposed) return { status: 'cancelled' };
        stack.opts.onError?.(error);
        return { status: 'failed', error };
    } finally {
        detach();
    }
    if (owner.disposed || stack.disposed) {
        discard();
        return { status: 'cancelled' };
    }
    const viewNode = viewInstance.node;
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
        registration,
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
            assertSyncValue(viewInstance.onMount(session, data), 'view.onMount');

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

/** 将调用方传来的视图键、参数和作用域提交到窗口打开流程。 */
export function open<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    ...args: OpenArgs<P>
): Promise<OpenResult<R>> {
    return openInternal(stack, key, args[0] as P, args[1] as OpenOptions | undefined);
}

/** 串联代码分包加载、依赖准备、资源租约及挂载，并保证取消或失败时释放本次持有。 */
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
