import type {
    Disposable,
    ScopeContract,
    UILayer,
    UIStackEntrySnapshot,
    UIStackSnapshot,
    ViewDescriptor,
} from '../contracts';

import { Scope } from '../core/scope';
import { signal } from '../core/signals';

import type { ViewRegistration, ActiveViewRecord, PooledViewEntry } from './ui-manager-types';

import type { RuntimeNode } from './node-host';
import { OVERLAY_ORDER, type UIManagerOptions } from './ui-manager-options';
import { forgeInvariant } from '../core/errors';
import { PopupQueue } from './window-popup-queue';
import { beginTwoPhaseClose } from './window-closing';

function toEntrySnapshot<TNode extends RuntimeNode>(
    rec: ActiveViewRecord<unknown, unknown, TNode>,
): UIStackEntrySnapshot {
    return Object.freeze({
        instanceId: rec.instanceId,
        viewId: rec.descriptor.key.id,
        layer: rec.descriptor.key.layer,
        ...(rec.descriptor.overlayKind ? { overlayKind: rec.descriptor.overlayKind } : {}),
        state: rec.state,
        inputLocked: rec.inputLocked,
        modal: rec.modal,
        timestamps: Object.freeze({ ...rec.timestamps }),
    });
}

/** 窗口管理器内部共享的注册表、各层实例、缓存及响应式栈快照。 */
export class WindowStackState<TNode extends RuntimeNode = RuntimeNode> {
    /** 管理器持有的总作用域。 */
    readonly rootScope = new Scope('ui-manager');

    /** 各个窗口层实际挂载的根节点。 */
    readonly layerRoots: Readonly<Record<UILayer, TNode>>;

    /** 按视图标识检索窗口注册。 */
    readonly descriptors = new Map<string, ViewRegistration<TNode>>();

    /** 按前缀登记的代码分包懒加载函数。 */
    readonly bundleLoaders = new Map<string, () => Promise<void>>();

    /** 同前缀请求共享安装任务。安装成功前，已发布的视图仍可打开，新注册仅在本批次可见。 */
    readonly inFlightBundleLoads = new Map<
        string,
        { task: Promise<void>; staged: Map<string, ViewRegistration<TNode>> }
    >();

    /** 可按注册版本复用的闲置视图。 */
    readonly idlePool = new Map<string, PooledViewEntry<TNode>>();

    private activeScene: ActiveViewRecord<unknown, unknown, TNode> | null = null;
    private candidateScene: ActiveViewRecord<unknown, unknown, TNode> | null = null;

    /** 已挂载的页面栈。 */
    readonly pageStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    /** 已挂载的弹窗栈。 */
    readonly popupStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    /** 已挂载的引导、提示和加载覆盖层。 */
    readonly overlayList: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    /** 仍在准备阶段、可以被取消的打开请求。 */
    readonly preparing = new Map<
        number,
        { entry: UIStackEntrySnapshot; scope: Scope; registration?: ViewRegistration<TNode> }
    >();

    /** 等待依次展示的弹窗队列。 */
    readonly popupQueue: PopupQueue<TNode> = new PopupQueue(this);

    /** 分配给新打开窗口的递增编号来源。 */
    nextInstanceId = 0;

    /** 视图没有单独指定时使用的默认退出超时毫秒数。 */
    readonly defaultExitTimeoutMs: number;

    /** 向外发布当前界面结构的信号。 */
    readonly stackSig;

    /** 取消管理器的低内存监听。 */
    readonly detachLowMemory: () => void;

    /** 管理器是否已经进入销毁流程。 */
    disposed = false;

    /** 创建各 UI 层节点，登记回收回调并建立初始快照。 */
    constructor(public readonly opts: UIManagerOptions<TNode>) {
        this.defaultExitTimeoutMs = opts.defaultExitTimeoutMs ?? 2000;

        const makeLayer = (name: string) => opts.host.createFullscreenChild(opts.rootNode, `Layer_${name}`);

        this.layerRoots = Object.freeze({
            scene: makeLayer('Scene'),
            page: makeLayer('Page'),
            popup: makeLayer('Popup'),
            overlay: makeLayer('Overlay'),
        });

        this.stackSig = signal<UIStackSnapshot>(this.buildSnapshot());
        this.detachLowMemory = opts.assets.onLowMemorySubscribe(() => {
            this.purgeIdlePool();
        });
    }

    /** 隔离错误上报器本身的异常，确保队列和清理工作继续完成。 */
    report(error: unknown): void {
        try {
            this.opts.onError?.(error);
        } catch {
            // 日志钩子不拥有窗口生命周期。
        }
    }

    /** 分开清理独立资源，任一资源释放失败不影响其余资源。 */
    cleanup(operation: () => void): void {
        try {
            operation();
        } catch (error) {
            this.report(error);
        }
    }

    /** 登记正在准备的请求，处理同层被新请求替换的情形。 */
    startRequest(key: { id: string; layer: UILayer }, owner?: ScopeContract) {
        const superseded =
            key.layer === 'scene' || key.layer === 'page'
                ? Array.from(this.preparing.values()).filter((request) => request.entry.layer === key.layer)
                : [];
        const previousCandidate = key.layer === 'scene' ? this.candidateScene : null;
        const id = ++this.nextInstanceId;
        const scope = this.rootScope.child('request:' + id);
        const requestedAtMs = this.opts.clock.deviceNowMs();
        const registration = this.descriptors.get(key.id);
        const descriptor = registration?.descriptor;
        this.preparing.set(id, {
            scope,
            registration,
            entry: Object.freeze({
                instanceId: id,
                viewId: key.id,
                layer: key.layer,
                overlayKind: descriptor?.overlayKind,
                state: 'preparing',
                inputLocked: true,
                modal: descriptor?.modal ?? (key.layer === 'popup' || descriptor?.overlayKind === 'loading'),
                timestamps: Object.freeze({ requestedAtMs }),
            }),
        });
        const cancelled = new Promise<{ status: 'cancelled' }>((resolve) => {
            scope.onDispose(() => {
                if (this.preparing.delete(id)) {
                    resolve({ status: 'cancelled' });
                    this.publishStack();
                }
            });
        });
        const detach = owner?.onDispose(() => scope.dispose());
        for (const request of superseded) this.cleanup(() => request.scope.dispose());
        if (previousCandidate) void beginTwoPhaseClose(this, previousCandidate, { status: 'cancelled' }, true);
        this.publishStack();
        return {
            id,
            scope,
            requestedAtMs,
            cancelled,
            finish: () => {
                const pending = this.preparing.delete(id);
                detach?.();
                this.cleanup(() => scope.dispose());
                if (pending) this.publishStack();
                if (key.layer === 'popup') void this.popupQueue.pump();
            },
        };
    }

    /** 入场完成后标成活动状态，返回是否仍可进入交互。 */
    markEntered(record: ActiveViewRecord<unknown, unknown, TNode>): boolean {
        record.entered = true;
        if (record.state !== 'entering' || record.businessScope.disposed) return false;
        record.state = 'active';
        record.timestamps.interactiveAtMs = this.opts.clock.deviceNowMs();
        if (record === this.candidateScene) {
            const previous = this.activeScene;
            this.activeScene = record;
            this.candidateScene = null;
            if (previous) void beginTwoPhaseClose(this, previous, { status: 'cancelled' }, true);
        }
        this.updateInput();
        this.publishStack();
        return true;
    }

    /** 进入关闭阶段并刷新栈内输入状态。 */
    markClosing<P, R>(record: ActiveViewRecord<P, R, TNode>): void {
        record.state = 'closing';
        record.inputLocked = true;
        record.timestamps.closingAtMs = this.opts.clock.deviceNowMs();
    }
    /** 登记一个具体视图描述并返回可撤销句柄。 */
    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        const id = descriptor.key.id;
        const staged = this.inFlightBundleLoads.size ? this.stagingFor(id) : undefined;
        forgeInvariant(
            !this.descriptors.has(id) && !staged?.has(id),
            'FORGE_UI_DUPLICATE_VIEW',
            `View "${id}" is already registered`,
        );
        const registration = { descriptor: descriptor as unknown as ViewDescriptor<unknown, unknown, UILayer, TNode> };
        (staged ?? this.descriptors).set(id, registration);
        return {
            dispose: () => {
                if (staged?.get(id) === registration) {
                    staged.delete(id);
                    return;
                }
                if (this.descriptors.get(id) !== registration) return;
                this.descriptors.delete(id);
                const idle = this.idlePool.get(id);
                if (idle) {
                    this.idlePool.delete(id);
                    this.destroyPooled(idle);
                    this.publishStack();
                }
                for (const pending of this.preparing.values())
                    if (pending.registration === registration) this.cleanup(() => pending.scope.dispose());
                for (const record of this.allActiveRecords()) {
                    if (record.registration === registration)
                        void beginTwoPhaseClose(this, record, { status: 'cancelled' });
                }
            },
        };
    }

    /** 登记按前缀匹配的分包加载器。 */
    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        forgeInvariant(viewIdPrefix.length > 0, 'FORGE_UI_BUNDLE_PREFIX_INVALID', 'viewIdPrefix must be non-empty');
        this.bundleLoaders.set(viewIdPrefix, loader);
        return {
            dispose: () => {
                if (this.bundleLoaders.get(viewIdPrefix) === loader) {
                    this.bundleLoaders.delete(viewIdPrefix);
                }
            },
        };
    }

    /** 选择与视图标识匹配的最长前缀加载器。 */
    findBundleLoader(viewId: string): { readonly prefix: string; readonly loader: () => Promise<void> } | null {
        let bestPrefix = '';
        let bestLoader: (() => Promise<void>) | null = null;
        for (const [prefix, loader] of this.bundleLoaders) {
            if (viewId.startsWith(prefix) && prefix.length > bestPrefix.length) {
                bestPrefix = prefix;
                bestLoader = loader;
            }
        }
        return bestLoader ? { prefix: bestPrefix, loader: bestLoader } : null;
    }

    private stagingFor(viewId: string) {
        // 加载器被撤销或替换后，原安装任务仍可能迟到注册。按在途任务归组，已占用的键继续参与查重。
        let longest = 0;
        let result: Map<string, ViewRegistration<TNode>> | undefined;
        for (const [prefix, { staged }] of this.inFlightBundleLoads) {
            if (staged.has(viewId)) return staged;
            if (prefix.length > longest && viewId.startsWith(prefix)) {
                longest = prefix.length;
                result = staged;
            }
        }
        return result;
    }

    /** 整批安装成功后一起发布，失败时丢弃临时注册并允许重试。 */
    startBundleLoad(prefix: string, loader: () => Promise<void>): Promise<void> {
        const staged = new Map<string, ViewRegistration<TNode>>();
        const task = Promise.resolve().then(async () => {
            try {
                if (this.disposed) return;
                await loader();
                if (!this.disposed) {
                    for (const [id, registration] of staged) this.descriptors.set(id, registration);
                }
            } finally {
                staged.clear();
                this.inFlightBundleLoads.delete(prefix);
            }
        });
        this.inFlightBundleLoads.set(prefix, { task, staged });
        return task;
    }

    /** 按层插入当前实例，完成场景替换或页面覆盖等操作。 */
    insertIntoLayer(record: ActiveViewRecord<unknown, unknown, TNode>): void {
        this.preparing.delete(record.instanceId);
        const layer = record.descriptor.key.layer;
        if (layer === 'scene') {
            this.candidateScene = record;
            return;
        }

        if (layer === 'page') {
            const prevTop = this.pageStack[this.pageStack.length - 1];
            this.pageStack.push(record);
            if (prevTop && (prevTop.state === 'active' || prevTop.state === 'entering')) {
                prevTop.state = 'suspended';
                prevTop.inputLocked = true;
                this.opts.host.setInputBlocked(prevTop.node, true);
                this.opts.host.setActive(prevTop.node, false);
                prevTop.view.onSuspend?.();
            }
            return;
        }

        if (layer === 'popup') {
            const prevPopup = this.popupStack[this.popupStack.length - 1];
            if (prevPopup && record.modal) {
                prevPopup.inputLocked = true;
                this.opts.host.setInputBlocked(prevPopup.node, true);
            }
            this.popupStack.push(record);
            return;
        }

        // Overlay layer sorted by `guide (10) < toast (20) < loading (30)`
        this.overlayList.push(record);
        this.overlayList.sort((a, b) => {
            const rankA = OVERLAY_ORDER[a.descriptor.overlayKind ?? 'toast'];
            const rankB = OVERLAY_ORDER[b.descriptor.overlayKind ?? 'toast'];
            return rankA - rankB || a.instanceId - b.instanceId;
        });
        let siblingCursor = 0;
        for (let i = 0; i < this.overlayList.length; i++) {
            const item = this.overlayList[i];
            if (item.blockerNode) {
                this.opts.host.setSiblingIndex(item.blockerNode, siblingCursor++);
            }
            this.opts.host.setSiblingIndex(item.node, siblingCursor++);
        }
    }

    /** 从记录所在的层移除实例并恢复可重新显示的页面。 */
    removeFromLayer(record: ActiveViewRecord<unknown, unknown, TNode>): void {
        const layer = record.descriptor.key.layer;
        if (layer === 'scene') {
            if (this.candidateScene === record) this.candidateScene = null;
            if (this.activeScene === record) this.activeScene = null;
            return;
        }

        if (layer === 'page') {
            const idx = this.pageStack.indexOf(record);
            if (idx >= 0) this.pageStack.splice(idx, 1);
            const newTop = this.pageStack[this.pageStack.length - 1];
            if (newTop && newTop.state === 'suspended') {
                newTop.state = newTop.entered ? 'active' : 'entering';
                this.opts.host.setActive(newTop.node, true);
                this.updateInput();
                newTop.view.onResume?.();
            }
            return;
        }

        if (layer === 'popup') {
            const idx = this.popupStack.indexOf(record);
            if (idx >= 0) this.popupStack.splice(idx, 1);
            this.updateInput();
            return;
        }

        const idx = this.overlayList.indexOf(record);
        if (idx >= 0) this.overlayList.splice(idx, 1);
        this.updateInput();
    }

    /** 回收已缓存的闲置视图并返回数量。 */
    purgeIdlePool(): number {
        const entries = Array.from(this.idlePool.values());
        this.idlePool.clear();
        for (const entry of entries) this.destroyPooled(entry);
        if (entries.length) this.publishStack();
        return entries.length;
    }

    private destroyPooled(entry: PooledViewEntry<TNode>): void {
        this.cleanup(() => {
            if (!this.opts.host.isDestroyed(entry.node)) this.opts.host.destroyNode(entry.node);
        });
        this.cleanup(() => entry.shellScope.dispose());
    }

    /** 收集场景、页面、弹窗和覆盖层中的当前实例。 */
    allActiveRecords(): Array<ActiveViewRecord<unknown, unknown, TNode>> {
        const list: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];
        if (this.activeScene) list.push(this.activeScene);
        if (this.candidateScene) list.push(this.candidateScene);
        for (let i = 0; i < this.pageStack.length; i++) list.push(this.pageStack[i]);
        for (let i = 0; i < this.popupStack.length; i++) list.push(this.popupStack[i]);
        for (let i = 0; i < this.overlayList.length; i++) list.push(this.overlayList[i]);
        return list;
    }

    /** 根据从上到下的层级、模态与状态更新输入拦截。 */
    updateInput(): void {
        const records = this.allActiveRecords();
        let blocked = false;
        for (let i = records.length - 1; i >= 0; i--) {
            const record = records[i];
            const locked = blocked || record.state !== 'active';
            if (locked !== record.inputLocked) {
                record.inputLocked = locked;
                this.opts.host.setInputBlocked(record.node, locked);
            }
            if (record.modal || record === this.candidateScene) blocked = true;
        }
    }

    /** 创建当前场景、准备中窗口、各层及队列的只读快照。 */
    buildSnapshot(): UIStackSnapshot {
        const pending = Array.from(this.preparing.values(), (request) => request.entry);
        const preparing = (layer: UIStackEntrySnapshot['layer']) => pending.filter((entry) => entry.layer === layer);
        return Object.freeze({
            scene: this.activeScene ? toEntrySnapshot(this.activeScene) : null,
            pendingScene: preparing('scene')[0] ?? (this.candidateScene ? toEntrySnapshot(this.candidateScene) : null),
            pages: Object.freeze(this.pageStack.map((r) => toEntrySnapshot(r)).concat(preparing('page'))),
            popups: Object.freeze(this.popupStack.map((r) => toEntrySnapshot(r)).concat(preparing('popup'))),
            overlays: Object.freeze(this.overlayList.map((r) => toEntrySnapshot(r)).concat(preparing('overlay'))),
            queuedPopups: this.popupQueue.size,
            pooledViews: Object.freeze(Array.from(this.idlePool.keys())),
        });
    }

    /** 通过信号通知观察者界面栈已经变化。 */
    publishStack(final = false): void {
        if (this.disposed && !final) return;
        // 信号观察者可能抛错，已经生效的栈变更仍需完成其生命周期。
        try {
            this.stackSig.set(this.buildSnapshot());
        } catch (error) {
            this.report(error);
        }
    }

    /** 返回最新栈快照，采样开启时附带相关耗时。 */
    inspect(): UIStackSnapshot {
        const snapshot = this.buildSnapshot();
        return this.opts.telemetry?.enabled
            ? Object.freeze({ ...snapshot, timings: this.opts.telemetry.inspect('ui') })
            : snapshot;
    }
}
