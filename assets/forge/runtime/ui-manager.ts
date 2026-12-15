import type { UIManagerOptions } from './ui-manager-options';
import type {
    Disposable,
    Confirmation,
    ConfirmOptions,
    OpenArgs,
    OpenResult,
    PopupQueueOptions,
    ReadonlySignal,
    ScopeContract,
    UILayer,
    UIManagerContract,
    UIStackSnapshot,
    ViewDescriptor,
    ViewKey,
} from '../contracts';
import type { RuntimeNode } from './node-host';
import { WindowStackState } from './window-stack-state.ts';
import { open } from './window-opening.ts';
import { closeTop, closeView, dispose } from './window-closing.ts';
import { Navigation, type NavigationResult, type PageEntry } from './navigation.ts';
import type { PopupStep, PopupValues, SequenceOptions } from './window-popup-queue';

const confirmationKey: ViewKey<Confirmation, boolean, 'popup'> = { id: 'forge.confirm', layer: 'popup' };

/** 管理窗口注册、打开、排队与关闭。调用方导入共享 ViewKey，具体视图在对应功能分包注册。 */
export class UIManager<TNode extends RuntimeNode = RuntimeNode> implements UIManagerContract<TNode> {
    private readonly windows: WindowStackState<TNode>;
    private readonly routes: Navigation<TNode>;

    /** 传入包含根节点、宿主、资源和时钟的选项，通常每个 UI 根共用一个管理器。 */
    constructor(options: UIManagerOptions<TNode>) {
        this.windows = new WindowStackState(options);
        this.routes = new Navigation(this.windows);
        const render = options.createConfirmation;
        if (render) this.register({ key: confirmationKey, createView: (_asset, scope) => render(scope) });
    }

    /** 界面栈的只读信号，订阅后可跟随窗口开关更新。 */
    get stack(): ReadonlySignal<UIStackSnapshot> {
        return this.windows.stackSig;
    }

    /** 注册一个窗口描述，返回可撤销注册的句柄。 */
    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable {
        return this.windows.register(descriptor);
    }

    /**
     * 按标识前缀加载尚未注册的视图。同前缀并发请求共享安装任务，已注册视图可直接打开。
     * 用回调收到的 views.register 登记分包视图，安装成功后整批发布。跨 await 后仍须使用该入口。
     * 撤销或替换加载器会阻止旧批次发布，已发给宿主的下载仍可继续。
     */
    registerBundleLoader(
        viewIdPrefix: string,
        loader: (views: Pick<UIManagerContract<TNode>, 'register'>) => Promise<void>,
    ): Disposable {
        return this.windows.bundles.register(viewIdPrefix, loader);
    }

    /**
     * 打开指定视图并等待它关闭。完成时读取 value，取消时收到 cancelled，加载或挂载失败时可检查 error。
     *
     * @example
     * ```ts
     * const result = await ui.open(BattleStagePageKey, { stageId: 1, runId }, { owner });
     * if (result.status === 'completed' && result.value.settlement === 'credited') {
     *     toasts.show(`获得 ${result.value.earnedGold} 金币`);
     * }
     * ```
     */
    open<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<OpenResult<R>> {
        return open(this.windows, key, ...args);
    }

    /** 打开页面并等待入场。返回 ready 后可通过 result 读取最终结果。 */
    navigate<P, R>(key: ViewKey<P, R, 'page'>, ...args: OpenArgs<P>): Promise<NavigationResult<R>> {
        return this.routes.navigate(key, args[0] as P, args[1]);
    }

    /** 按打开顺序读取当前页面历史。传入页面键时返回该页的强类型入参。 */
    history<P = unknown>(key?: ViewKey<P, unknown, 'page'>): readonly PageEntry<P>[] {
        return this.windows.pageStack
            .filter((page) => page.state !== 'closing' && (!key || page.descriptor.key.id === key.id))
            .map((page) => ({ viewId: page.descriptor.key.id, instanceId: page.instanceId, params: page.params as P }));
    }

    /** 遵循系统返回策略，优先取消弹窗，否则恢复前一页，保留根页面。 */
    back(): Promise<boolean> {
        return this.closeTop();
    }

    /** 登记一个随 owner 失效的外部入口。decode 应在参数不合法时抛错。 */
    registerLink<P, R>(
        name: string,
        key: ViewKey<P, R, 'page'>,
        decode: (input: unknown) => NoInfer<P>,
        owner: ScopeContract,
    ): Disposable {
        return this.routes.registerLink(name, key, decode, owner);
    }

    /** 精确匹配已登记入口，校验外部参数后再打开页面。 */
    openLink(name: string, input: unknown): Promise<NavigationResult<unknown>> {
        return this.routes.openLink(name, input);
    }

    /** 显示短文本确认框。跟随窗口栈处理返回键、模态遮挡和调用方销毁。 */
    async confirm(
        message: string,
        { owner, title = '确认', accept = '确定', cancel = '取消' }: ConfirmOptions,
    ): Promise<boolean> {
        const result = await this.open(confirmationKey, { message, title, accept, cancel }, { owner });
        if (result.status === 'failed') throw result.error;
        return result.status === 'completed' && result.value;
    }

    /** 只关心选择结果时使用。正常完成返回结果，取消或失败返回 undefined。 */
    async modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined> {
        const result = await this.open(key, ...args);
        return result.status === 'completed' ? result.value : undefined;
    }

    /** 将弹窗加入队列，按优先级从高到低依次打开，同级先进先出。 */
    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>> {
        return this.windows.popupQueue.enqueue(key, params, options);
    }

    /** 按序显示一组弹窗并收集结果。任一步取消或失败就停止。 */
    sequence<const S extends readonly PopupStep[]>(
        steps: S,
        options?: SequenceOptions,
    ): Promise<OpenResult<PopupValues<S>>> {
        return this.windows.popupQueue.sequence(steps, options);
    }

    /** 尝试关闭栈顶的弹窗或页面。可以指定层级，返回是否成功处理。 */
    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean> {
        return closeTop(this.windows, targetLayer);
    }

    /** 按视图键取消当前匹配的窗口，返回是否找到并处理。 */
    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean> {
        return closeView(this.windows, key);
    }

    /** 清空闲置的 keepOne 视图并返回清理数量。 */
    purgeIdlePool(): number {
        return this.windows.purgeIdlePool();
    }

    /** 读取当前栈快照，供调试、返回键策略或状态展示。 */
    inspect(): UIStackSnapshot {
        return this.windows.inspect();
    }

    /** 查看窗口和请求持有的作用域树。 */
    inspectScopes() {
        return this.windows.rootScope.inspect();
    }

    /** 查询可定位控件的挂载根。节点只在本次查询期间使用。 */
    inspectMounts() {
        return this.windows.allActiveRecords().map((record) => ({
            node: record.node,
            instance: record.instanceId,
            view: record.descriptor.key.id,
            interactive: record.state === 'active' && !record.inputLocked,
        }));
    }

    /** 窗口持有的作用域根。视觉和业务作用域是外壳的子级，闲置池没有活跃实例编号。 */
    inspectViewOwners() {
        const roots: { scope: number; view: string; instance?: number }[] = [];
        for (const { scope, entry, shellScopeId } of this.windows.preparing.values()) {
            roots.push({ scope: scope.id, view: entry.viewId, instance: entry.instanceId });
            if (shellScopeId !== undefined)
                roots.push({ scope: shellScopeId, view: entry.viewId, instance: entry.instanceId });
        }
        for (const record of this.windows.allActiveRecords()) {
            const view = record.descriptor.key.id,
                instance = record.instanceId;
            roots.push(
                { scope: record.requestScopeId, view, instance },
                { scope: record.shellScope.id, view, instance },
            );
        }
        for (const pooled of this.windows.idlePool.values())
            roots.push({ scope: pooled.shellScope.id, view: pooled.viewId });
        return roots;
    }

    /** 结束管理器，清理活跃窗口、队列与缓存池。 */
    dispose(): void {
        return dispose(this.windows);
    }
}

export { type UIManagerOptions } from './ui-manager-options';
