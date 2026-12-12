import type { UILayer, OverlayKind, ViewLifecycleTimestamps } from '../contracts';

/** 一次窗口或资源操作的计时阶段，如分包加载、资源准备或释放。 */
export type TimingPhase = 'code' | 'prepare' | 'resources' | 'mount' | 'interactive' | 'release';
/** 一次窗口或资源操作的耗时记录，用来查找冷启动或回收中的慢步骤。 */
export interface RuntimeTiming {
    /** 被测量的打开、获取或释放操作。 */
    readonly kind: 'ui.open' | 'ui.release' | 'asset.acquire' | 'asset.release';
    /** 对应的视图或资源标识。 */
    readonly key: string;
    /** 操作成功、失败或被取消。 */
    readonly outcome: 'ok' | 'failed' | 'cancelled';
    /** 冷加载、缓存命中、实例池复用或合并在途请求，未分类时为 null。 */
    readonly cache: 'cold' | 'warm' | 'pooled' | 'joined' | null;
    /** 操作开始的时刻，单位毫秒。 */
    readonly startedAtMs: number;
    /** 整个操作的耗时，单位毫秒。 */
    readonly durationMs: number;
    /** 每个已记录阶段及其相对起点的累计毫秒数。 */
    readonly phases: readonly { readonly phase: TimingPhase; readonly elapsedMs: number }[];
}
/** 可选的运行耗时记录。 */
interface TimingInspection {
    /** 最近采集的操作计时样本。 */
    readonly timings?: readonly RuntimeTiming[];
}
/** 资源缓存诊断快照，显示租约、内存估值和命中情况。 */
export interface AssetCacheStats extends TimingInspection {
    /** 正等待宿主并发名额的物理加载数，已包含在 inFlightCount 内。 */
    readonly queuedCount?: number;
    /** 已经交给宿主的物理加载数。 */
    readonly runningCount?: number;
    /** 当前资源估算字节，包括有租约与闲置的条目。 */
    readonly residentBytes?: number;
    /** 当前驻留的资源条目数。 */
    readonly residentCount: number;
    /** 正在持有资源的租约总数。 */
    readonly activeLeaseCount: number;
    /** 正在进行的资源加载数。 */
    readonly inFlightCount: number;
    /** 可被逐出的闲置资源数。 */
    readonly lruCount: number;
    /** 闲置缓存占用的估算字节数。 */
    readonly lruBytes: number;
    /** 闲置缓存允许的最大字节数。 */
    readonly maxLruBytes: number;
    /** 记录到的资源内存估算峰值，单位字节。 */
    readonly peakBytes: number;
    /** 同步读取命中次数。 */
    readonly syncHits: number;
    /** 同步读取未命中次数。 */
    readonly syncMisses: number;
    /** 合并到已有加载请求的次数。 */
    readonly deduplicatedLoads: number;
    /** 闲置资源累计逐出次数。 */
    readonly evictions: number;
    /** 逐出后再次加载资源的次数。 */
    readonly reloadsAfterEviction: number;
}

/** 一个窗口实例在快照中的层级、状态及时间记录。 */
export interface UIStackEntrySnapshot {
    /** 本次打开分配的编号。 */
    readonly instanceId: number;
    /** 窗口对应的视图标识。 */
    readonly viewId: string;
    /** 所在的场景、页面、弹窗或覆盖层。 */
    readonly layer: UILayer;
    /** 覆盖层的具体用途。 */
    readonly overlayKind?: OverlayKind;
    /** 当前处于准备、入场、活动、暂停或关闭阶段。 */
    readonly state: 'preparing' | 'entering' | 'active' | 'suspended' | 'closing';
    /** 当前是否锁定输入。 */
    readonly inputLocked: boolean;
    /** 是否阻挡下层交互。 */
    readonly modal: boolean;
    /** 该实例已到达各阶段的毫秒时间戳。 */
    readonly timestamps: ViewLifecycleTimestamps;
}

/** 整个 UI 栈在某一时刻的只读快照，用于排查窗口层级、排队和缓存。 */
export interface UIStackSnapshot extends TimingInspection {
    /** 当前场景，无场景时为 null。 */
    readonly scene: UIStackEntrySnapshot | null;
    /** 正在准备切换的新场景，没有时为 null。 */
    readonly pendingScene: UIStackEntrySnapshot | null;
    /** 当前页面栈。 */
    readonly pages: readonly UIStackEntrySnapshot[];
    /** 当前弹窗栈。 */
    readonly popups: readonly UIStackEntrySnapshot[];
    /** 当前显示的覆盖层。 */
    readonly overlays: readonly UIStackEntrySnapshot[];
    /** 仍在等待打开的弹窗数量。 */
    readonly queuedPopups: number;
    /** 缓存池中待复用的视图标识。 */
    readonly pooledViews: readonly string[];
}
