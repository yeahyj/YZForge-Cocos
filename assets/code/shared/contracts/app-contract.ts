import type {
    AssetCacheContract,
    CalendarClockContract,
    ClockDriver,
    RedDotEngineContract,
    ScopeContract,
    UIManagerContract,
} from '@forge/contracts';
import type { WalletLedger } from '@code/shared/wallet/WalletLedger';
import type { SettleBattle } from './battle-contract';

/** 业务视图所需的短提示接口，可在测试中替换。 */
export interface ToastPort {
    /** 把一条玩家可读的消息加入提示队列。 */
    show(message: string, options?: { readonly durationMs?: number; readonly deduplicate?: boolean }): void;
}

/** 安装页面分包时共有的服务，由启动层提供。 */
interface ViewModuleContext<TNode> {
    /** 分包的生命周期。把注册与订阅交给它释放。 */
    readonly scope: ScopeContract;
    /** 在此注册页面声明并打开其他页面。 */
    readonly ui: UIManagerContract<TNode>;
    /** 从指定资源包加载页面资源。 */
    readonly assets: AssetCacheContract;
    /** 显示面向玩家的短提示。 */
    readonly toasts: ToastPort;
}

/** 启动层传给大厅分包的依赖。 */
export interface LobbyInstallContext<TNode> extends ViewModuleContext<TNode> {
    /** 大厅与战斗共用的持久化钱包。 */
    readonly wallet: WalletLedger;
    /** 按项目日历规则计算每日活动的日期键。 */
    readonly calendarClock: CalendarClockContract;
    /** 注册补给资格并将其绑定到大厅节点。 */
    readonly redDots: RedDotEngineContract<TNode>;
}

/** 启动层传给战斗分包的依赖，支持直接从战斗启动。 */
export interface BattleInstallContext<TNode> extends ViewModuleContext<TNode> {
    /** 为本场模拟提供前台经过时间。 */
    readonly clock: ClockDriver;
    /** 把本局原始奖励交给钱包并返回结算状态。 */
    readonly settleBattle: SettleBattle;
}

/** 代码分包入口约定。启动层加载入口类后调用 install。 */
export interface FeatureBundleInstaller<C> {
    /** 安装在入口加载完成后执行，视图注册统一归属于分包作用域。 */
    install(context: C): void;
}
