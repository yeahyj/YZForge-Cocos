import type {
    ManagedViewInstance,
    OpenResult,
    ScopeContract,
    UILayer,
    ViewCachePolicy,
    ViewDescriptor,
    ViewKey,
} from '../contracts';
import type { Scope } from '../core/scope';
import type { RuntimeNode } from './node-host';

/** 关闭后由 keepOne 保留的一个视图实例。 */
export interface PooledViewEntry<TNode extends RuntimeNode> {
    /** 用于检索闲置视图的键。 */
    readonly viewId: string;
    /** 待复用节点。 */
    readonly node: TNode;
    /** 待重新接收 onMount 的视图组件。 */
    readonly view: ManagedViewInstance<unknown, unknown, TNode>;
    /** 在闲置期间继续持有节点和相关资产的作用域。 */
    readonly shellScope: Scope;
    /** 同一个物理实例的复用次数标记，下次从池中取出时递增。 */
    generation: number;
}

/** 一项可被撤销或替换的视图注册。 */
export interface ViewRegistration<TNode> {
    /** 本次注册使用的视图描述。 */
    readonly descriptor: ViewDescriptor<unknown, unknown, UILayer, TNode>;
}

/** 界面栈内部对一次打开的记录，区分业务、过渡和缓存节点的生命周期。 */
export interface ActiveViewRecord<P, R, TNode extends RuntimeNode> {
    /** 当前打开的唯一编号。 */
    readonly instanceId: number;
    /** 创建该实例时使用的视图注册记录。 */
    readonly registration: ViewRegistration<TNode>;
    /** 本次使用物理实例的代数，用于标记每轮打开的视觉作用域。 */
    readonly generation: number;
    /** 控制准备、显示及关闭的描述。 */
    readonly descriptor: ViewDescriptor<P, R, UILayer, TNode>;
    /** 已挂载的根节点。 */
    readonly node: TNode;
    /** 模态输入遮罩节点，没有时为空。 */
    readonly blockerNode: TNode | null;
    /** 该窗口的托管视图实例。 */
    readonly view: ManagedViewInstance<P, R, TNode>;
    /** 持有可复用实例本体的作用域。 */
    readonly shellScope: Scope;
    /** 维持视觉表现直到退场结束的作用域。 */
    readonly visualScope: Scope;
    /** 负责交互、订阅及本轮业务资源的作用域。 */
    readonly businessScope: Scope;
    /** 窗口是否采用模态交互。 */
    readonly modal: boolean;
    /** 关闭时采用的实例复用策略。 */
    readonly cachePolicy: ViewCachePolicy;
    /** 窗口当前的生命周期阶段。 */
    state: 'preparing' | 'entering' | 'active' | 'suspended' | 'closing';
    /** 是否已经走到入场完成。 */
    entered: boolean;
    /** 窗口当前是否锁定输入。 */
    inputLocked: boolean;
    /** 已确定的关闭结果。 */
    settledResult: OpenResult<R> | null;
    /** 已启动的关闭任务，用于合并重复请求。 */
    closingPromise: Promise<void> | null;
    /** 需要立即结束退场等待时调用的回调。 */
    forceAbortExit: (() => void) | null;
    /** 将最终窗口结果交给打开方。 */
    resolveOpen: (result: OpenResult<R>) => void;
    /** 同一次打开的最终结果任务。 */
    readonly openPromise: Promise<OpenResult<R>>;
    /** 打开及关闭各阶段记录的毫秒时间。 */
    readonly timestamps: {
        requestedAtMs: number;
        preparedAtMs?: number;
        mountedAtMs?: number;
        interactiveAtMs?: number;
        closingAtMs?: number;
        disposedAtMs?: number;
    };
}

/** 一项排队中的弹窗请求，包含顺序、取消归属及结果出口。 */
export interface QueuedPopupTask {
    /** 入队顺序号，同一优先级时先来先开。 */
    readonly seq: number;
    /** 出队优先级。 */
    readonly priority: number;
    /** 待打开的弹窗键。 */
    readonly key: ViewKey<unknown, unknown, 'popup'>;
    /** 打开时传入的业务参数。 */
    readonly params: unknown;
    /** 请求所属作用域，释放即取消本次排队。 */
    readonly owner?: ScopeContract;
    /** 完成该请求等待的窗口结果。 */
    readonly resolve: (result: OpenResult<unknown>) => void;
    /** 排队期间是否已被取消。 */
    cancelled: boolean;
    /** 移除与调用方作用域的关联。 */
    detachOwner: () => void;
}
