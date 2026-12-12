import type { AssetCacheContract, AssetKey } from './contracts-assets-ui';
import type { Disposable, NotPromise, ScopeContract } from './contracts-lifecycle';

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
