import type { AssetKey, AssetKind, UILayer, ViewKey } from './contracts-assets-ui';
import type { Disposable, NotPromise, ReadonlySignal, ScopeContract, SyncFn } from './contracts-lifecycle';

// 共享视图键、资源键和红点键

/** 创建跨包可共享的窗口键。传入唯一标识和层级，用泛型声明打开参数及完成时的返回值。 */
export function defineViewKey<P = void, R = void, L extends UILayer = UILayer>(id: string, layer: L): ViewKey<P, R, L> {
    return Object.freeze({ id, layer });
}

/** 创建资源键。依次传入唯一标识、Creator 分包名、包内路径、资产类型和可选的字节估值。 */
export function defineAssetKey<K extends AssetKind>(
    id: string,
    bundle: string,
    path: string,
    type: K,
    estimatedBytes?: number,
): AssetKey<K> {
    return Object.freeze(
        estimatedBytes !== undefined ? { id, bundle, path, type, estimatedBytes } : { id, bundle, path, type },
    );
}

/** 为红点定义稳定的唯一标识，叶子、汇总节点和界面绑定共用同一个键。 */
export function defineRedDotKey(id: string): RedDotKey {
    return Object.freeze({ id });
}

// 声音播放与通道控制

/** 混音通道。bgm 为背景音乐，sfx 为音效，voice 为语音。 */
export type AudioChannelKind = 'bgm' | 'sfx' | 'voice';

/** 控制这一次音效的响度、并发、冷加载时效与生命周期。 */
export interface AudioSfxOptions {
    /** 本次播放的相对音量。 */
    readonly volume?: number;
    /** 选择音效或语音通道。 */
    readonly channel?: 'sfx' | 'voice';
    /** 相同资源的短时间触发合并窗口，单位毫秒，默认 35。 */
    readonly mergeWindowMs?: number;
    /** 同一音频允许同时播放的最大实例数，默认 3。 */
    readonly maxConcurrency?: number;
    /** 播放优先级，越高越难被抢占，默认 0。 */
    readonly priority?: number;
    /** 冷加载超过该毫秒数后丢弃过时音效，默认 180。 */
    readonly maxColdDelayMs?: number;
    /** 将播放绑定到此作用域，适合随窗口或玩法退出而停止。 */
    readonly owner?: ScopeContract;
}

/** 控制本次背景音乐的音量、循环和归属。 */
export interface AudioBgmOptions {
    /** 这首背景音乐自身的音量系数。 */
    readonly volume?: number;
    /** 是否循环播放背景音乐，默认 true。 */
    readonly loop?: boolean;
    /** 控制背景音乐播放生命周期的作用域。 */
    readonly owner?: ScopeContract;
}

/** 同步触发播放后立即得到的票据，可判断是否开始、等待加载、被合并或被丢弃。 */
export interface AudioPlaybackTicket {
    /** 触发当下的处理结果，loading 表示仍在加载，playing 表示已开始。 */
    readonly status:
        'playing' | 'loading' | 'merged' | 'dropped-concurrency' | 'dropped-suspended' | 'dropped-disposed';
    /** 此次触发使用的音频资源标识。 */
    readonly keyId: string;
    /** 请求停止这次播放。 */
    stop(): void;
}

/** 音频引擎当前播放、复用及暂停状态的诊断快照。 */
export interface AudioEngineStats {
    /** 实际使用的小游戏或原生后端。 */
    readonly backendKind: 'minigame' | 'native';
    /** 当前选中的背景音乐资源标识，没有时为 null。 */
    readonly bgmKeyId: string | null;
    /** 背景音乐当前是否正在播放。 */
    readonly bgmPlaying: boolean;
    /** 当前活跃的音效数量。 */
    readonly activeSfxCount: number;
    /** 音频后端已池化的上下文数量。 */
    readonly pooledContextCount: number;
    /** 已被合并的音效触发累计次数。 */
    readonly mergedCount: number;
    /** 因并发限制被丢弃的音效累计次数。 */
    readonly concurrencyDroppedCount: number;
    /** 是否因应用进入后台而暂停。 */
    readonly suspendedByBackground: boolean;
    /** 是否因临时暂停请求而暂停。 */
    readonly suspendedByHold: boolean;
    /** 尚未释放的临时暂停请求数。 */
    readonly activeHoldCount: number;
    /** 引擎当前是否静音。 */
    readonly muted: boolean;
}

/** 同步触发背景音乐和短音效，并统一管理各通道音量与临时暂停。 */
export interface AudioEngineContract extends Disposable {
    /** 立即触发短音效并返回播放票据。是否需要加载可从票据状态读取。 */
    sfx(key: AssetKey<'AudioClip'>, options?: AudioSfxOptions): AudioPlaybackTicket;
    /** 切换背景音乐，返回本次播放票据。快速切歌时只有当前请求能接管播放。 */
    bgm(key: AssetKey<'AudioClip'>, options?: AudioBgmOptions): AudioPlaybackTicket;
    /** 停止当前背景音乐。 */
    stopBgm(): void;
    /** 设置主音量或指定通道音量，取值 0 到 1。 */
    setVolume(channel: 'master' | AudioChannelKind, volume: number): void;
    /** 读取主音量或指定通道音量。 */
    getVolume(channel: 'master' | AudioChannelKind): number;
    /** 切换全局静音。 */
    setMuted(muted: boolean): void;
    /** 临时暂停音频并返回释放函数。可绑定 owner。所有暂停请求结束且返回前台后才恢复背景音乐。 */
    acquireSuspensionHold(reason: string, owner?: ScopeContract): () => void;
    /** 查看当前曲目、音效并发、合并及暂停状态。 */
    inspect(): AudioEngineStats;
}

// 红点计数与汇总

/** 红点树节点的共享键，可在业务与界面之间传递。 */
export interface RedDotKey {
    /** 唯一标识此红点节点的字符串。 */
    readonly id: string;
}

/** 父节点的汇总策略。sum 累加数量，any 表示是否有提醒，max 取子节点最大数量。 */
export type RedDotAggregateMode = 'sum' | 'any' | 'max';

/** 自定义父节点的同步计数函数，输入按 children 的顺序排列。 */
export type RedDotComputeFn = (childCounts: readonly number[]) => NotPromise<number>;

/** 控制红点节点显示圆点还是数量。 */
export interface RedDotBindOptions<TNode = unknown> {
    /** 选择只显示圆点或显示数量。 */
    readonly display?: 'dot' | 'count';
    /** 显示数量时写入文字的节点。 */
    readonly labelNode?: TNode;
    /** 界面可展示的最大计数，超过时使用上限提示。 */
    readonly maxDisplayCount?: number;
}

/** 将业务状态映射为红点计数，可将多个子节点汇总后绑定到界面。 */
export interface RedDotEngineContract<TNode = unknown> extends Disposable {
    /** 定义可手动更新的叶子节点，返回句柄用于注销。 */
    defineLeaf(key: RedDotKey, initialCount?: number, owner?: ScopeContract): Disposable;
    /** 让红点跟随数值或布尔信号，返回句柄用于解除关联。 */
    bindSignal(key: RedDotKey, source: ReadonlySignal<number | boolean>, owner?: ScopeContract): Disposable;
    /** 定义一组子红点的汇总方式，可选预置规则或同步计算函数。 */
    defineGroup(
        key: RedDotKey,
        children: readonly RedDotKey[],
        mode?: RedDotAggregateMode | RedDotComputeFn,
        owner?: ScopeContract,
    ): Disposable;
    /** 更新已定义叶子节点的提醒数量。 */
    setCount(key: RedDotKey, count: number): void;
    /** 读取指定红点当前的数量。 */
    getCount(key: RedDotKey): number;
    /** 取得红点计数的只读信号，适合 ViewModel 订阅。 */
    signalOf(key: RedDotKey): ReadonlySignal<number>;
    /** 把计数绑定到徽标节点，返回解绑函数。owner 释放时自动解绑。 */
    bindNode(key: RedDotKey, badgeNode: TNode, owner: ScopeContract, options?: RedDotBindOptions<TNode>): () => void;
}

// 渠道、隐私和设备能力

/** 当前游戏运行的渠道标识，用于选择宿主能力及渠道适配器。 */
export type PlatformChannel = 'wechat' | 'douyin' | 'android-apk' | 'ios-app' | 'web-preview';

/** passthrough 走宿主授权，pending 等待选择，granted 和 declined 表示同意与拒绝，disposed 表示门禁已关闭。 */
export type PrivacyConsentStatus = 'passthrough' | 'pending' | 'granted' | 'declined' | 'disposed';

/** 管理隐私协议版本和同意状态，受保护的操作可在读取设备信息前使用此入口。 */
export interface PrivacyGateContract extends Disposable {
    /** 当前运行渠道。 */
    readonly platform: PlatformChannel;
    /** 当前生效的隐私政策版本。 */
    readonly policyVersion: number;
    /** 可订阅的隐私状态，界面可据此展示授权入口。 */
    readonly status: ReadonlySignal<PrivacyConsentStatus>;
    /** 当前是否允许执行受保护操作。 */
    readonly consented: boolean;
    /** 累计拦截的受保护操作次数。 */
    readonly blockedAttemptCount: number;
    /** 检查权限。未获同意时抛出 FORGE_PRIVACY_BLOCKED，operation 用于定位被拦截的操作。 */
    assertConsented(operation: string): void;
    /** 记录用户同意当前版本的隐私政策。 */
    grantConsent(): void;
    /** 记录用户拒绝当前版本的隐私政策。 */
    declineConsent(): void;
    /** 等待允许受保护操作。可传 owner 以便界面退出时结束等待。 */
    whenConsented(owner?: ScopeContract): Promise<void>;
    /** 检查同意状态后同步执行 reader，fieldName 标记所读取的信息。 */
    readProtectedDeviceInfo<T>(fieldName: string, reader: SyncFn<T>): T;
}

/** 系统返回键的处理结果，区分覆盖层拦截、关闭弹窗、退出页面、确认退出与关闭中忽略。 */
export type BackRouteAction =
    'blocked-by-overlay' | 'closed-popup' | 'popped-page' | 'exit-confirm' | 'ignored-closing';

/** 设备画质档位，按高、中、低选择渲染与特效预算。 */
export type QualityTier = 'high' | 'medium' | 'low';

/** 一个画质档位生效后的具体渲染参数。 */
export interface QualityProfile {
    /** 配置对应的画质档位。 */
    readonly tier: QualityTier;
    /** 目标帧率，每秒 30 或 60 帧。 */
    readonly targetFps: 30 | 60;
    /** 渲染分辨率缩放系数。 */
    readonly renderScale: number;
    /** 特效粒子数量预算。 */
    readonly maxParticles: number;
    /** 是否启用后处理。 */
    readonly enablePostProcess: boolean;
    /** 镜头震动强度缩放系数。 */
    readonly shakeScale: number;
}

/** 内存压力等级，用于决定本次回收的范围。 */
export type MemoryPressureLevel = 'moderate' | 'low' | 'critical';

/** 一次内存告警触发后的实际清理结果。 */
export interface MemoryReliefReport {
    /** 触发清理的内存压力等级。 */
    readonly level: MemoryPressureLevel;
    /** 是否已停止预热。 */
    readonly haltedWarmups: boolean;
    /** 本次回收的缓存资源数量。 */
    readonly trimmedAssetCount: number;
    /** 本次清理的闲置界面实例数量。 */
    readonly purgedUiViewCount: number;
    /** 本次从节点池释放的节点数。 */
    readonly releasedPoolNodes: number;
    /** 本次实际释放的分包名称。 */
    readonly releasedBundles: readonly string[];
    /** 清理后降至的画质档位，没有降档时为 null。 */
    readonly qualityDowngradedTo: QualityTier | null;
}
