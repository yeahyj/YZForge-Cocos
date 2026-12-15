import type {
    ManagedViewInstance,
    OpenOptions,
    ScopeContract,
    OpenResult,
    UILayer,
    ViewCachePolicy,
    ViewDescriptor,
    ViewKey,
    ViewSessionHandle,
    OpenArgs,
} from '../contracts';
import { ForgeError, assertSyncValue, isPromiseLike } from '../core/errors.ts';
import type { TimingSample } from './telemetry';
import type { ActiveViewRecord } from './ui-manager-types';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import { beginTwoPhaseClose } from './window-closing.ts';

// 只在被覆盖时挂起。关闭页面也会唤醒这里的等待，使挂载流程能正常退出。
function waitForResume<TNode extends RuntimeNode>(record: ActiveViewRecord<unknown, unknown, TNode>) {
    return new Promise<void>((resolve) => {
        const resume = () => {
            record.resumeEntrance = undefined;
            detach();
            resolve();
        };
        const detach = record.businessScope.onDispose(resume);
        record.resumeEntrance = resume;
    });
}

async function openMeasured<TNode extends RuntimeNode, P, R>(
    stack: WindowStackState<TNode>,
    key: ViewKey<P, R>,
    params: P,
    instanceId: number,
    requestedAtMs: number,
    owner: ScopeContract,
    timing?: TimingSample,
    onEntered?: (instanceId: number) => void,
): Promise<OpenResult<R>> {
    if (stack.disposed) {
        return Object.freeze({
            status: 'failed',
            error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
        });
    }
    if (owner.disposed) {
        return Object.freeze({ status: 'cancelled' });
    }

    let registration = stack.descriptors.get(key.id);
    timing?.cache(registration ? 'warm' : 'cold');
    const lazyBundle = registration ? null : stack.bundles.load(key.id);
    if (lazyBundle) {
        if (lazyBundle.joined) timing?.cache('joined');
        try {
            await lazyBundle.task;
        } catch (error) {
            if (owner.disposed || stack.disposed) return Object.freeze({ status: 'cancelled' });
            stack.report(error);
            return Object.freeze({ status: 'failed', error });
        }
        if (owner.disposed || stack.disposed || !lazyBundle.current()) return Object.freeze({ status: 'cancelled' });
        registration = stack.descriptors.get(key.id);
    }
    if (!registration) {
        const err = new ForgeError('FORGE_UI_VIEW_NOT_REGISTERED', `View "${key.id}" is not registered`);
        stack.report(err);
        return Object.freeze({ status: 'failed', error: err });
    }
    timing?.stage('code');
    if (registration.descriptor.key.layer !== key.layer) {
        const err = new ForgeError(
            'FORGE_UI_LAYER_MISMATCH',
            `ViewKey "${key.id}" declared layer "${key.layer}" but registered as "${registration.descriptor.key.layer}"`,
        );
        stack.report(err);
        return Object.freeze({ status: 'failed', error: err });
    }

    const descriptor = registration.descriptor as unknown as ViewDescriptor<P, R, UILayer, TNode>;
    const request = stack.preparing.get(instanceId);
    if (request) request.registration = registration;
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
    if (request) request.shellScopeId = shellScope.id;
    const visualScope = shellScope.child('visual:g' + generation);
    let viewInstance: ManagedViewInstance<P, R, TNode> | undefined = pooled?.view as
        ManagedViewInstance<P, R, TNode> | undefined;
    const host = stack.opts.host;
    const layer = descriptor.key.layer;
    const isModal =
        descriptor.modal ?? (layer === 'popup' || (layer === 'overlay' && descriptor.overlayKind === 'loading'));
    const layerRoot = stack.layerRoots[layer];
    let blockerNode: TNode | null = null;
    const discard = () => {
        stack.cleanup(() => {
            if (blockerNode && !host.isDestroyed(blockerNode)) host.destroyNode(blockerNode);
        });
        stack.cleanup(() => {
            if (viewInstance && !host.isDestroyed(viewInstance.node)) host.destroyNode(viewInstance.node);
        });
        stack.cleanup(() => shellScope.dispose());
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
        if (owner.disposed || stack.disposed) {
            discard();
            return { status: 'cancelled' };
        }
        // 接入宿主时，激活、挂载和模态遮罩都可能触发组件回调或抛错。
        if (isModal) {
            blockerNode = host.createFullscreenChild(layerRoot, `ModalBlocker_${key.id}_${instanceId}`);
            host.setInputBlocked(blockerNode, true);
        }
        host.setInputBlocked(viewInstance.node, true);
        host.setActive(viewInstance.node, true);
        host.appendChild(layerRoot, viewInstance.node);
    } catch (error) {
        void Promise.allSettled(tasks);
        discard();
        if (owner.disposed || stack.disposed) return { status: 'cancelled' };
        stack.report(error);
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

    let resolveOpen!: (res: OpenResult<R>) => void;
    const openPromise = new Promise<OpenResult<R>>((resolve) => {
        resolveOpen = resolve;
    });

    const record: ActiveViewRecord<P, R, TNode> = {
        instanceId,
        requestScopeId: owner.id,
        params,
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

    const detachOwner = owner.onDispose(() => {
        void beginTwoPhaseClose(stack, record, Object.freeze({ status: 'cancelled' }), true);
    });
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

            // onMount 或栈观察者可以同步打开下一页。
            while (layerRecord.state === 'suspended' && !businessScope.disposed) await waitForResume(layerRecord);
            if (viewInstance.playEnterTransition && record.state === 'entering') {
                const enterScope = businessScope.child('enter-transition');
                try {
                    await viewInstance.playEnterTransition(enterScope);
                } finally {
                    if (!enterScope.disposed) enterScope.dispose();
                }
            }

            // 动画在挂起期间结束时，恢复后继续交付，不再播放第二次。
            while (record.state === 'suspended' && !businessScope.disposed) await waitForResume(layerRecord);
            if (stack.markEntered(layerRecord)) {
                timing?.stage('interactive');
                timing?.end('ok');
                if (!businessScope.disposed) onEntered?.(instanceId);
            }
        } catch (error) {
            stack.report(error);
            await beginTwoPhaseClose(stack, record, Object.freeze({ status: 'failed', error }), true);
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
    onEntered?: (instanceId: number) => void,
): Promise<OpenResult<R>> {
    if (stack.disposed)
        return Promise.resolve({
            status: 'failed',
            error: new ForgeError('FORGE_UI_DISPOSED', 'UIManager is disposed'),
        });
    if (options?.owner?.disposed) return Promise.resolve({ status: 'cancelled' });
    const request = stack.startRequest(key, options?.owner);
    const timing = stack.opts.telemetry?.begin('ui.open', key.id);
    const task = openMeasured(stack, key, params, request.id, request.requestedAtMs, request.scope, timing, onEntered);
    return Promise.race([request.cancelled, task])
        .finally(request.finish)
        .then((result) => {
            timing?.end(result.status === 'failed' ? 'failed' : result.status === 'completed' ? 'ok' : 'cancelled');
            return result;
        });
}
