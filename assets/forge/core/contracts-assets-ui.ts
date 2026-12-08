import type { AssetCacheStats, UIStackSnapshot } from './inspection';
import type { Disposable, NotPromise, ReadonlySignal, ScopeContract } from './contracts-lifecycle';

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

/** 按资源键共享加载结果，通过租约跟踪使用者并回收闲置资源。 */
export interface AssetCacheContract extends Disposable {
    /** 同步查看已驻留或仍在闲置缓存中的资源。未命中返回 undefined，也不会发起加载。要跨帧持有资产，请用 acquireSync 或 acquire 取得租约。 */
    getSync<K extends AssetKind>(key: AssetKey<K>): AssetTypeMap[K] | undefined;
    /** 同步获取已缓存资源的租约并绑定 owner。未命中返回 undefined。 */
    acquireSync<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): AssetLease<AssetTypeMap[K]> | undefined;

    /** 异步取得绑定到 owner 的租约。相同键共享在途加载。加载期间 owner 被释放时，以 FORGE_SCOPE_DISPOSED 结束等待。 */
    acquire<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): Promise<AssetLease<AssetTypeMap[K]>>;

    /** 并行获取首屏所需的一组资源，租约随 owner 一起释放。 */
    preload(keys: readonly AssetKey[], owner: ScopeContract): Promise<void>;

    /** 按最近最少使用顺序回收零引用资源，直到达到目标字节数。省略目标时使用缓存预算，返回回收数量。 */
    trimLru(targetBytes?: number): number;

    /** 响应低内存通知，回收当前可释放的闲置资源。 */
    onLowMemory(): void;

    /** 等待正在进行的底层加载结束，适合关闭或测试时使用。 */
    whenIdle(): Promise<void>;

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

/** 控制排队弹窗的归属与出队顺序。 */
export interface PopupQueueOptions extends OpenOptions {
    /** 优先级越高越早打开，同级按入队顺序，默认 0。 */
    readonly priority?: number;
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

    /** 按视图标识前缀注册懒加载函数。第一次尝试打开对应窗口时加载分包。释放返回句柄可撤销注册。 */
    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable;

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

    /** 只关心选择结果时使用。正常完成返回结果，取消或失败返回 undefined。 */
    modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined>;

    /** 将弹窗加入队列，按优先级从高到低依次打开，同级先进先出。 */
    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>>;

    /** 尝试关闭栈顶的弹窗或页面。可以指定层级，返回是否成功处理。 */
    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean>;

    /** 按视图键取消当前匹配的窗口，返回是否找到并处理。 */
    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean>;

    /** 清空闲置的 keepOne 视图并返回清理数量。 */
    purgeIdlePool(): number;

    /** 读取当前栈快照，供调试、返回键策略或状态展示。 */
    inspect(): UIStackSnapshot;
}

// 虚拟列表的模板、布局和复用接口

/** 列表项的稳定标识，排序或插入后应仍指向同一条数据。 */
export type VirtualItemKey = string | number;

/** 内嵌模式复用 Content 下的模板节点。分离模式通过 assets 加载独立的预制体。绑定完成后都使用同一套列表接口。 */
export type VirtualTemplateSource<TNode = unknown> =
    | {
          /** 选择使用 Content 下的内嵌模板或独立预制体。 */
          readonly mode: 'embedded-template';
          /** Content 的直接子节点名称。未指定节点或名称时优先取未激活的子节点，否则取第一个子节点。 */
          readonly templateNodeName?: string;
          /** 已有的模板节点，给定时优先使用。 */
          readonly templateNode?: TNode;
      }
    | {
          /** 选择使用 Content 下的内嵌模板或独立预制体。 */
          readonly mode: 'part-prefab';
          /** 独立单元预制体的资源键，配合列表的 assets 选项使用。 */
          readonly prefab: AssetKey<'Prefab'>;
      };

/** 定义列表方向、单元尺寸、内边距及可视区外预留行数，尺寸使用宿主布局坐标单位。 */
export interface VirtualListLayoutConfig<T> {
    /** 主轴滚动方向，默认竖向。 */
    readonly direction?: 'vertical' | 'horizontal';
    /** 竖向时每行的项数，横向时每列的项数。 */
    readonly columns?: number;
    /** 单元的物理宽度。 */
    readonly itemWidth: number;
    /** 单元物理高度，支持常量或按数据与索引计算高度。 */
    readonly itemHeight: number | ((item: T, index: number) => number);
    /** 横向相邻单元间距。 */
    readonly spacingX?: number;
    /** 纵向相邻单元间距。 */
    readonly spacingY?: number;
    /** 内容顶部内边距。 */
    readonly paddingTop?: number;
    /** 内容底部内边距。 */
    readonly paddingBottom?: number;
    /** 内容左侧内边距。 */
    readonly paddingLeft?: number;
    /** 内容右侧内边距。 */
    readonly paddingRight?: number;
    /** 可视区域前后额外保留的行数，默认 1。 */
    readonly overscanRows?: number;
}

/** 描述一个可复用单元当前绑定的数据。异步请求应关联本次绑定的 scope。 */
export interface VirtualSlotContext<T, TNode = unknown> {
    /** 物理槽位编号，复用后保持不变。 */
    readonly slotIndex: number;
    /** 显示当前记录的节点。 */
    readonly node: TNode;
    /** 每次重新绑定时递增的版本号，可用于识别过期回调。 */
    readonly generation: number;
    /** 仅在此次绑定期间有效。换行或停放时立即释放。 */
    readonly scope: ScopeContract;
    /** 当前记录在数据列表中的索引，从 0 开始。 */
    readonly index: number;
    /** 本次绑定记录的稳定键。 */
    readonly key: VirtualItemKey;
    /** 传给 bindSlot 的当前业务数据。 */
    readonly data: T;
}

/** 挂载虚拟列表需要的模板、布局和绑定回调。物理节点可反复对应不同记录。 */
export interface VirtualListOptions<T, TNode = unknown, TCellState = void> {
    /** 拥有整个列表的作用域，结束时回收列表。 */
    readonly owner: ScopeContract;
    /** 分离预制体模板所需的资源缓存。 */
    readonly assets?: AssetCacheContract;
    /** 选择内容节点里的模板或独立预制体。 */
    readonly source: VirtualTemplateSource<TNode>;
    /** 从记录提取稳定且唯一的键，供重排和复用时识别记录。 */
    readonly keyOf: (item: T, index: number) => VirtualItemKey;
    /** 控制尺寸、间距、排列和可见范围。 */
    readonly layout: VirtualListLayoutConfig<T>;
    /** 首次预建的物理槽位数，省略时由视口容量与缓冲行估算。 */
    readonly warmupSlots?: number;
    /** 预热时每帧最多新建的槽位数，默认 8。0 或 Infinity 表示立即创建。 */
    readonly maxCreatePerFrame?: number;
    /** 每个物理槽位只执行一次，可缓存组件引用供后续绑定使用。 */
    readonly initSlot?: (node: TNode, slotIndex: number) => TCellState;
    /**
     * 每次槽位显示新记录时同步更新节点。异步资源请求可关联 ctx.scope，回调本身需同步返回。
     *
     * @example
     * ```ts
     * // 模板根节点挂有 Creator 的 Label 组件。
     * const list = engine.mount({
     *     owner,
     *     source: { mode: 'embedded-template' },
     *     layout: { itemWidth: 280, itemHeight: 48 },
     *     keyOf: (item: { id: string; title: string }) => item.id,
     *     initSlot: (node) => node.getComponent(Label)!,
     *     bindSlot: ({ data }, label) => { label.string = data.title; },
     * });
     * list.setItems([{ id: 'daily', title: '每日补给' }]);
     * ```
     */
    readonly bindSlot: (ctx: VirtualSlotContext<T, TNode>, state: TCellState) => NotPromise<void>;
}

/** 虚拟列表诊断快照，用来检查滚动范围、节点复用和绑定次数。 */
export interface VirtualListSnapshot {
    /** 数据记录总数。 */
    readonly totalCount: number;
    /** 当前已覆盖范围的起始索引，含预留行。 */
    readonly visibleStartIndex: number;
    /** 当前已覆盖范围的末项索引，含预留行。空列表为 -1。 */
    readonly visibleEndIndex: number;
    /** 列表持有的物理槽位总数。 */
    readonly residentSlotCount: number;
    /** 已绑定记录、正在使用的槽位数。 */
    readonly activeSlotCount: number;
    /** 已停放并等待复用的槽位数。 */
    readonly parkedSlotCount: number;
    /** 主轴方向当前滚动距离。 */
    readonly scrollOffset: number;
    /** 整段内容沿主轴的长度。 */
    readonly contentExtent: number;
    /** 累计执行数据绑定的次数。 */
    readonly bindCount: number;
    /** 本次使用的模板来源。 */
    readonly templateMode: 'embedded-template' | 'part-prefab';
}

/** 操作一次挂载的虚拟列表。先 setItems，后续局部变化可用 updateItem。 */
export interface VirtualListHandle<T> extends Disposable {
    /** 当前数据记录数。 */
    readonly count: number;
    /** 替换整份数据。第二个参数为 true 时滚回起点，默认保留当前位置并按新范围调整。 */
    setItems(items: readonly T[], resetScroll?: boolean): void;
    /** 按从 0 开始的索引更新单条数据，按需重绑和更新尺寸。 */
    updateItem(index: number, item: T): void;
    /** 按主轴距离滚动到指定偏移量。 */
    scrollToOffset(offset: number): void;
    /** 将指定索引滚动到视口起点、中间或末端，默认起点。 */
    scrollToIndex(index: number, align?: 'start' | 'center' | 'end'): void;
    /** 更新主轴和可选的横轴视口尺寸，尺寸变化时调用。 */
    setViewportSize(mainAxisSize: number, crossAxisSize?: number): void;
    /** 按当前数据、滚动位置及视口重新计算显示内容。 */
    refresh(): void;
    /** 等待模板和列表预热准备完成。 */
    whenReady(): Promise<void>;
    /** 获取可视范围、节点数、滚动偏移及绑定次数的快照。 */
    inspect(): VirtualListSnapshot;
}

/** 将列表模板与宿主节点连接的入口。 */
export interface VirtualListContract<TNode = unknown> {
    /** 挂载列表并返回操作句柄。用句柄设置数据、定位记录和回收列表。 */
    mount<T, TCellState = void>(options: VirtualListOptions<T, TNode, TCellState>): VirtualListHandle<T>;
}
