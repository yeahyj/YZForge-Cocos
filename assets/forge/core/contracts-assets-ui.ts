import type { AssetCacheStats, UIStackSnapshot } from './inspection';
import type { Disposable, ReadonlySignal, ScopeContract } from './contracts-lifecycle';

// 资源键、缓存与租约

/** 资源加载器可识别的 Creator 资产类型。声明资源键时按实际导入类型选择。 */
export type AssetKind =
    | 'Prefab'
    | 'SpriteFrame'
    | 'SpriteAtlas'
    | 'Texture2D'
    | 'ImageAsset'
    | 'JsonAsset'
    | 'AudioClip'
    | 'SkeletonData'
    | 'Material'
    | 'Font';

/** 资源种类到实际对象类型的映射。宿主可以通过声明合并让获取精灵帧、音频等操作得到具体类型。 */
export interface AssetTypeMap {
    /** 没有专门类型声明的资源以 unknown 交给调用方。 */
    readonly [kind: string]: unknown;
}

/** 描述资源在哪个分包、以什么类型加载。把键放在共享契约里，视图通过缓存获取租约。 */
export interface AssetKey<K extends AssetKind = AssetKind> {
    /** 全项目稳定且唯一的资源标识，缓存按它复用同一资源。 */
    readonly id: string;
    /** Creator 资源分包名称，如 `res-lobby`。 */
    readonly bundle: string;
    /** 分包内交给加载器的相对路径。 */
    readonly path: string;
    /** 加载器需要的资产类型，如 `Prefab` 或 `JsonAsset`。 */
    readonly type: K;
    /** 可选的内存占用估值，单位为字节，包含 CPU 和纹理占用，供缓存预算使用。 */
    readonly estimatedBytes?: number;
}

/** 对已加载资源的一次持有。通常交给当前作用域管理，也可提前调用 release。 */
export interface AssetLease<T = unknown> {
    /** 本次获取使用的资源键。 */
    readonly key: AssetKey;
    /** 可交给节点或业务读取的资源对象，应在租约有效期间使用。 */
    readonly asset: T;
    /** 当前租约是否已归还。 */
    readonly released: boolean;
    /** 归还本次持有。其他租约仍可继续使用同一资源。 */
    release(): void;
}

/** 只影响尚未进入宿主的加载，依次用于可交互首屏、普通请求和后台预热。 */
export type AssetLoadPriority = 'critical' | 'normal' | 'background';

/** 按资源键共享加载结果，通过租约跟踪使用者并回收闲置资源。 */
export interface AssetCacheContract extends Disposable {
    /** 同步查看已驻留或仍在闲置缓存中的资源。未命中返回 undefined，也不会发起加载。要跨帧持有资产，请用 acquireSync 或 acquire 取得租约。 */
    getSync<K extends AssetKind>(key: AssetKey<K>): AssetTypeMap[K] | undefined;
    /** 同步获取已缓存资源的租约并绑定 owner。未命中返回 undefined。 */
    acquireSync<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): AssetLease<AssetTypeMap[K]> | undefined;

    /** 异步取得绑定到 owner 的租约。相同键共享在途加载。加载期间 owner 被释放时，以 FORGE_SCOPE_DISPOSED 结束等待。 */
    acquire<K extends AssetKind>(
        key: AssetKey<K>,
        owner: ScopeContract,
        priority?: AssetLoadPriority,
    ): Promise<AssetLease<AssetTypeMap[K]>>;

    /** 并行获取首屏所需的一组资源，租约随 owner 一起释放。 */
    preload(keys: readonly AssetKey[], owner: ScopeContract, priority?: AssetLoadPriority): Promise<void>;

    /** 按最近最少使用顺序回收零引用资源，直到达到目标字节数。省略目标时使用缓存预算，返回回收数量。 */
    trimLru(targetBytes?: number): number;

    /** 响应低内存通知，回收当前可释放的闲置资源。 */
    onLowMemory(): void;

    /** 等待逻辑请求结束。超时后未结束的宿主加载仍计入 runningCount 与 inFlightCount。 */
    whenIdle(): Promise<void>;

    /** 从当前驻留量开始跟踪本次采样的资源占用峰值（字节）。owner 释放后读数冻结。 */
    trackResidentPeak(owner: ScopeContract): () => number;

    /** 读取缓存持有数、在途加载和内存估值等诊断数据。 */
    inspect(): AssetCacheStats;
}

// 场景、页面、弹窗及覆盖层

/** 窗口所属层级。场景用 scene，页面用 page，弹窗用 popup，提示或引导用 overlay。 */
export type UILayer = 'scene' | 'page' | 'popup' | 'overlay';

/** 覆盖层的用途，区分引导、轻提示和加载提示。 */
export type OverlayKind = 'guide' | 'toast' | 'loading';

/** 关闭后如何处理视图实例。none 释放实例，keepOne 为同一个视图键保留一个可复用实例。 */
export type ViewCachePolicy = 'none' | 'keepOne';

/** 跨包窗口标识。泛型依次是打开参数、窗口返回值和层级。调用方持有这个键即可打开窗口。 */
export interface ViewKey<P = void, R = void, L extends UILayer = UILayer> {
    /** 路由使用的稳定标识。懒加载按标识前缀匹配业务分包。 */
    readonly id: string;
    /** 窗口打开时所在的 UI 层。 */
    readonly layer: L;
    /** 仅供 TypeScript 推断打开参数，业务通过 open 传参。 */
    readonly __params?: (params: P) => void;
    /** 仅供 TypeScript 推断完成值，业务通过 session.finish 返回结果。 */
    readonly __result?: () => R;
}

/** 打开窗口并等待关闭后的结果。用 status 判断该读业务返回值、处理取消还是查看失败原因。 */
export type OpenResult<R> =
    | {
          /** 窗口已通过 finish 完成，可以读取业务结果 value。 */
          readonly status: 'completed';
          /** 窗口通过 session.finish 提交的业务结果。 */
          readonly value: R;
      }
    | {
          /** 窗口已取消，例如玩家返回或调用方作用域已释放。 */
          readonly status: 'cancelled';
      }
    | {
          /** 打开流程出错，error 保留具体原因。 */
          readonly status: 'failed';
          /** 准备、加载或显示窗口失败时保留的原因。 */
          readonly error: unknown;
      };

/** 打开窗口时传给 UI 管理器的选项。 */
export interface OpenOptions {
    /** 调用方的作用域。它结束时，已打开或正在排队的窗口会被取消。 */
    readonly owner?: ScopeContract;
}

/** 一次确认的显示文本。项目可从自己的词表传入本地化字符串。 */
export interface Confirmation {
    /** 确认内容。 */
    readonly message: string;
    /** 窗口标题。 */
    readonly title: string;
    /** 肯定操作。 */
    readonly accept: string;
    /** 取消操作。 */
    readonly cancel: string;
}

/** 由调用方决定生命周期，文本默认使用中文。 */
export interface ConfirmOptions extends Partial<Omit<Confirmation, 'message'>> {
    /** 归属结束时关闭弹窗并返回 false。 */
    readonly owner: ScopeContract;
}

/** 控制排队弹窗的归属与出队顺序。 */
export interface PopupQueueOptions extends OpenOptions {
    /** 优先级越高越早打开，同级按入队顺序，默认 0。 */
    readonly priority?: number;
}

/** 页面入场即返回 ready，可单独等待它关闭。入场前结束则直接返回最终结果。 */
export type NavigationResult<R> =
    | OpenResult<R>
    | {
          /** 本次页面已经挂载并结束入场。 */
          readonly status: 'ready';
          /** 本次页面的实例编号，区分同一页面的多次打开。 */
          readonly instanceId: number;
          /** 关闭时交付的完成、取消或失败结果。 */
          readonly result: Promise<OpenResult<R>>;
      };

/** 栈中仍然存活的一个页面，保留原始入参和实例编号。 */
export interface PageEntry<P = unknown> {
    /** 注册时使用的页面标识。 */
    readonly viewId: string;
    /** 页面实例编号。 */
    readonly instanceId: number;
    /** 调用方传入的参数引用，按只读方式使用。 */
    readonly params: P;
}

const stepType = Symbol('popup-step');

/** 通过 popupStep 将弹窗键与其入参配对，保留完成值的类型。 */
export interface PopupStep<R = unknown> {
    /** 弹窗键。 */
    readonly key: ViewKey<never, R, 'popup'>;
    /** 已通过键的参数类型检查的入参。 */
    readonly params: unknown;
    /** 仅通过 popupStep 创建步骤。 */
    readonly [stepType]: true;
}

/** 按照步骤顺序推断每个弹窗的返回值。 */
export type PopupValues<S extends readonly PopupStep[]> = {
    readonly [K in keyof S]: S[K] extends PopupStep<infer R> ? R : never;
};

/** 弹窗序列共用优先级、归属及互斥规则。 */
export interface SequenceOptions extends PopupQueueOptions {
    /** 同组有排队或展示中的序列时，新的请求直接返回 cancelled。 */
    readonly exclusiveGroup?: string;
}

/** 定义序列中的一个弹窗，入参为 void 时可以省略。 */
export function popupStep<P, R>(
    key: ViewKey<P, R, 'popup'>,
    ...args: [P] extends [void] ? [params?: P] : [params: P]
): PopupStep<R> {
    return { key, params: args[0], [stepType]: true };
}

/** 根据窗口参数类型生成 open 的参数列表。参数类型为 void 的窗口可以省略 params。 */
export type OpenArgs<P> = [P] extends [void] ? [params?: P, options?: OpenOptions] : [params: P, options?: OpenOptions];

/** 窗口一次打开过程的毫秒时间戳。尚未到达的阶段没有值。 */
export interface ViewLifecycleTimestamps {
    /** 收到打开请求的时刻。 */
    readonly requestedAtMs: number;
    /** 资源和准备数据就绪的时刻。 */
    readonly preparedAtMs?: number;
    /** 实例挂入界面的时刻。 */
    readonly mountedAtMs?: number;
    /** 入场完成、窗口可以交互的时刻。 */
    readonly interactiveAtMs?: number;
    /** 开始关闭的时刻。 */
    readonly closingAtMs?: number;
    /** 完成清理的时刻。 */
    readonly disposedAtMs?: number;
}

/** 单次打开窗口的会话。视图从中读入参、管理订阅，并在交互结束时返回结果。 */
export interface ViewSessionHandle<P, R> {
    /** 本次打开的实例编号，可区分同一窗口的多次打开。 */
    readonly instanceId: number;
    /** 调用 open 时传入的业务参数。 */
    readonly params: P;
    /** 交互作用域。关闭一开始就释放，将按钮、订阅和业务任务绑定到这里。 */
    readonly scope: ScopeContract;
    /** 视觉作用域。退出动画期间仍有效，适合持有节点与动画资源。 */
    readonly visualScope: ScopeContract;
    /** 检查窗口当前是否锁定输入，异步交互恢复后可用它确认还能否响应操作。 */
    readonly isInputLocked: () => boolean;
    /** 完成窗口并把结果传给等待 open 的调用方。返回的 Promise 等待关闭处理。 */
    finish: (...args: [R] extends [void] ? [result?: R] : [result: R]) => Promise<void>;
    /** 取消并关闭窗口，调用方收到 cancelled。 */
    cancel: () => Promise<void>;
}

/** UI 管理器实际挂载的视图实例。实现 onMount 连接数据和交互，其他钩子按需要实现。 */
export interface ManagedViewInstance<P = unknown, R = unknown, TNode = unknown, Data = unknown> {
    /** 挂入对应 UI 层的根节点。 */
    readonly node: TNode;
    /** 每次挂载都接收新的 session 和 prepare 的结果，在此绑定本次会话的监听。 */
    onMount(session: ViewSessionHandle<P, R>, data: Data): void;
    /** 窗口被遮挡或暂停时调用。 */
    onSuspend?(): void;
    /** 窗口恢复为活动状态时调用。 */
    onResume?(): void;
    /** 播放入场效果，可将动画绑定到传入的过渡作用域。 */
    playEnterTransition?(transitionScope: ScopeContract): Promise<void> | void;
    /** 播放退场效果。交互作用域此时已结束，使用传入的过渡作用域。 */
    playExitTransition?(transitionScope: ScopeContract): Promise<void> | void;
    /** 缓存实例前重置视觉与临时数据，为下次挂载做准备。 */
    onResetForPool?(): void;
}

/** 描述窗口如何准备、创建、展示和回收。功能分包加载后把它注册到 UIManager。 */
export interface ViewDescriptor<
    P = unknown,
    R = unknown,
    L extends UILayer = UILayer,
    TNode = unknown,
    Data = unknown,
> {
    /** 决定路由、入参、结果类型及层级的共享视图键。 */
    readonly key: ViewKey<P, R, L>;
    /** 打开前准备业务数据，使用 owner 管理准备过程中获取的资源。结果传给 onMount。 */
    readonly prepare?: (owner: ScopeContract, params: P) => Data | Promise<Data>;
    /** 实例化视图所用的预制体资源键。 */
    readonly prefab?: AssetKey<'Prefab'>;
    /** 与窗口一同预加载的资源键。 */
    readonly preloadAssets?: readonly AssetKey[];
    /** 关闭后是否保留一个实例用于下次打开。 */
    readonly cachePolicy?: ViewCachePolicy;
    /** 是否采用模态行为，阻挡下层交互。 */
    readonly modal?: boolean;
    /** 覆盖层的用途，供管理器安排显示顺序。 */
    readonly overlayKind?: OverlayKind;
    /** 退出过渡最多等待的毫秒数。 */
    readonly exitTimeoutMs?: number;
    /** 用已加载的预制体及视觉作用域构造管理器可挂载的视图实例。 */
    readonly createView: (
        prefabAsset: unknown | undefined,
        visualScope: ScopeContract,
    ) => ManagedViewInstance<P, R, TNode, Data>;
}

/** 统一管理场景、页面、弹窗和覆盖层，负责分包加载、窗口栈和关闭结果。 */
export interface UIManagerContract<TNode = unknown> extends Disposable {
    /** 界面栈的只读信号，订阅后可跟随窗口开关更新。 */
    readonly stack: ReadonlySignal<UIStackSnapshot>;

    /** 按视图标识前缀注册懒加载函数。使用传入的注册器提交本次安装的窗口。 */
    registerBundleLoader(
        viewIdPrefix: string,
        loader: (views: Pick<UIManagerContract<TNode>, 'register'>) => Promise<void>,
    ): Disposable;

    /** 注册一个窗口描述，返回可撤销注册的句柄。 */
    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable;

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
    open<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<OpenResult<R>>;

    /** 打开页面并等待入场。返回 ready 后可通过 result 读取最终结果。 */
    navigate<P, R>(key: ViewKey<P, R, 'page'>, ...args: OpenArgs<P>): Promise<NavigationResult<R>>;

    /** 按打开顺序读取当前页面历史。传入页面键时返回该页的强类型入参。 */
    history<P = unknown>(key?: ViewKey<P, unknown, 'page'>): readonly PageEntry<P>[];

    /** 遵循系统返回策略，优先取消弹窗，否则恢复前一页，保留根页面。 */
    back(): Promise<boolean>;

    /** 登记一个随 owner 失效的外部入口。decode 应在参数不合法时抛错。 */
    registerLink<P, R>(
        name: string,
        key: ViewKey<P, R, 'page'>,
        decode: (input: unknown) => NoInfer<P>,
        owner: ScopeContract,
    ): Disposable;

    /** 精确匹配已登记入口，校验外部参数后再打开页面。 */
    openLink(name: string, input: unknown): Promise<NavigationResult<unknown>>;

    /** 打开通用确认框。确认返回 true，返回键、取消或作用域结束返回 false，加载失败抛出原始错误。 */
    confirm(message: string, options: ConfirmOptions): Promise<boolean>;

    /** 只关心选择结果时使用。正常完成返回结果，取消或失败返回 undefined。 */
    modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined>;

    /** 将弹窗加入队列，按优先级从高到低依次打开，同级先进先出。 */
    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>>;

    /** 按序显示一组弹窗并收集结果。任一步取消或失败就停止。 */
    sequence<const S extends readonly PopupStep[]>(
        steps: S,
        options?: SequenceOptions,
    ): Promise<OpenResult<PopupValues<S>>>;

    /** 尝试关闭栈顶的弹窗或页面。可以指定层级，返回是否成功处理。 */
    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean>;

    /** 按视图键取消当前匹配的窗口，返回是否找到并处理。 */
    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean>;

    /** 清空闲置的 keepOne 视图并返回清理数量。 */
    purgeIdlePool(): number;

    /** 读取当前栈快照，供调试、返回键策略或状态展示。 */
    inspect(): UIStackSnapshot;
}
