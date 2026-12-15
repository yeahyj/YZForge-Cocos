import { ForgeError } from '../core/errors.ts';
import type { HttpAbortSignal } from './http';

/** 渠道平台标识，支持内建实现和项目自行登记的宿主。 */
export type GamePlatform = string;

/** 可作为 SDK 参数传递并可序列化的 JSON 值，支持基础值、数组及字符串键对象。 */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** 启动配置选定的应用版本和渠道。 */
export interface GameSelection {
    /** 本次运行对应的应用版本。 */
    readonly appVersion: string;
    /** 本次选中的渠道标识。 */
    readonly channel: string;
}

/** 可复用的渠道分享模板。每次分享变化的 query 在调用时另传。 */
export interface ShareTemplate {
    /** 渠道分享卡片的标题。 */
    readonly title: string;
    /** 可选的分享话题。 */
    readonly topic?: string;
    /** 可选的分享图片地址。 */
    readonly imageUrl?: string;
}

/** 启动后使用的只读渠道配置快照，包含当前平台、服务地址和已登记的 SDK 能力。 */
export interface GameConfig {
    /** 当前应用版本。 */
    readonly appVersion: string;
    /** 渠道的稳定标识。 */
    readonly channel: string;
    /** 供人阅读的渠道名称。 */
    readonly channelName: string;
    /** 目标宿主平台标识。 */
    readonly platform: GamePlatform;
    /** 该渠道配置适用的构建目标。 */
    readonly buildTargets: readonly string[];
    /** 此渠道在平台登记的应用标识。 */
    readonly platformAppId: string;
    /** 标识配置内容版本的摘要。 */
    readonly configHash: string;
    /** 业务 API、资源和可选远程配置地址。 */
    readonly endpoints: {
        /** 业务 API 的基础地址。 */
        readonly apiBaseUrl: string;
        /** 当前渠道远程资源的基础地址。 */
        readonly resourceBaseUrl: string;
        /** 多渠道共享资源的可选基础地址。 */
        readonly commonResourceBaseUrl?: string;
        /** 需要独立拉取远程配置时使用的地址。 */
        readonly remoteConfigUrl?: string;
    };
    /** 渠道集成实现、广告位映射、分享模板、参数与默认超时。 */
    readonly sdk: {
        /** 选择的平台实现或自定义集成名称，对应 integrations 的键。 */
        readonly integration: string;
        /** 从业务广告位名映射到渠道投放单元编号。 */
        readonly ads: Readonly<Record<string, string>>;
        /** 按业务模板名登记可用的分享内容。 */
        readonly share: Readonly<Record<string, ShareTemplate>>;
        /** 传给渠道集成的可序列化扩展参数。 */
        readonly parameters: Readonly<Record<string, JsonValue>>;
        /** 渠道调用的默认超时，单位毫秒。 */
        readonly timeoutMs: number;
    };
    /** 预览时是否启用模拟 SDK。 */
    readonly previewMockSdk: boolean;
}

/** 深复制并冻结 JSON 渠道配置，返回可以在多个业务模块间共享的快照。 */
export function freezeGameConfig(config: GameConfig): GameConfig {
    const freeze = (value: unknown): void => {
        if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    };
    const copy: GameConfig = JSON.parse(JSON.stringify(config)) as GameConfig;
    freeze(copy);
    return copy;
}

/** 独立运行和单元测试的默认离线配置，可以用它构造最小渠道环境。 */
export const standaloneGameConfig: GameConfig = freezeGameConfig({
    appVersion: '0.0.0',
    channel: 'standalone',
    channelName: '独立框架',
    platform: 'web',
    buildTargets: ['web-mobile', 'web-desktop'],
    platformAppId: '',
    configHash: '',
    previewMockSdk: false,
    endpoints: { apiBaseUrl: '', resourceBaseUrl: '' },
    sdk: {
        integration: 'platform',
        ads: {},
        share: {},
        parameters: {},
        timeoutMs: 10000,
    },
});

/** SDK 调用失败时抛出的结构化错误，可按 code 区分未支持、未就绪及渠道失败。 */
export class SdkError extends ForgeError {
    /** 传入稳定错误码和可读消息，可选附加诊断上下文。 */
    constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
        super(code, message, details);
        this.name = 'SdkError';
    }
}

/** 平台登录获得的临时凭据，交给自己的服务端换取业务会话。 */
export interface PlatformCredential {
    /** platform 表示宿主提供的凭据。 */
    readonly kind: 'platform';
    /** 发出凭据的平台名。 */
    readonly provider: string;
    /** 平台登录临时代码。 */
    readonly code?: string;
    /** 支持匿名登录的平台可能返回此代码。 */
    readonly anonymousCode?: string;
    /** 是否来自预览模拟器。 */
    readonly simulated: boolean;
}

/** 第三方渠道登录返回的身份凭据，交给服务端校验。 */
export interface ChannelCredential {
    /** channel 表示第三方渠道凭据。 */
    readonly kind: 'channel';
    /** 提供凭据的渠道标识。 */
    readonly provider: string;
    /** 渠道侧的用户标识。 */
    readonly userId: string;
    /** 渠道签发的会话凭据。 */
    readonly token: string;
    /** 渠道附带的可序列化字段。 */
    readonly extra?: Readonly<Record<string, JsonValue>>;
    /** 是否来自模拟渠道。 */
    readonly simulated: boolean;
}

/** 安卓游戏道具支付参数，应与服务端创建的渠道订单一致。 */
export interface GamePaymentOptions {
    /** 选择 game 支付类型。 */
    readonly mode: 'game';
    /** 传给渠道的环境标志，当前契约固定为 0。 */
    readonly env: 0;
    /** 渠道的道具商品类型，固定为 2。 */
    readonly goodType: 2;
    /** 服务端下单确定的正整数金额，按渠道对应货币单位传入。 */
    readonly orderAmount: number;
    /** 渠道收银台展示的商品名称。 */
    readonly goodName: string;
    /** 人民币支付使用 CNY。 */
    readonly currencyType: 'CNY';
    /** 使用 Android 收银端。 */
    readonly platform: 'android';
    /** 该订单所属的分区标识。 */
    readonly zoneId: string;
    /** 用于关联服务端订单的自定义标识。 */
    readonly customId: string;
    /** 随订单传给平台的附加信息。 */
    readonly extraInfo: string;
}

/** 抖音 iOS 钻石道具支付参数，来自服务端订单。 */
export interface DouyinDiamondPaymentOptions {
    /** 选择 douyin-diamond 支付类型。 */
    readonly mode: 'douyin-diamond';
    /** 渠道道具商品类型，固定为 2。 */
    readonly goodType: 2;
    /** 该笔订单消耗的钻石数量。 */
    readonly orderAmount: number;
    /** 收银台展示的商品名称。 */
    readonly goodName: string;
    /** 钻石货币标识 DIAMOND。 */
    readonly currencyType: 'DIAMOND';
    /** 使用 iOS 收银端。 */
    readonly platform: 'ios';
    /** 该订单所属的分区标识。 */
    readonly zoneId: string;
    /** 用于关联业务订单的自定义编号。 */
    readonly customId: string;
    /** 随订单传给渠道的附加信息。 */
    readonly extraInfo: string;
}

/** 微信道具直购使用的签名订单参数，由服务端提供。 */
export interface WechatGoodsPaymentOptions {
    /** 选择 wechat-goods 道具直购。 */
    readonly mode: 'wechat-goods';
    /** 服务端订单中确认的金额。 */
    readonly orderAmount: number;
    /** 服务端返回的待签订单数据。 */
    readonly signData: string;
    /** 服务端返回的支付签名。 */
    readonly paySig: string;
    /** 按渠道要求随订单提交的签名。 */
    readonly signature: string;
}
/** 按 mode 选择安卓游戏支付、抖音 iOS 钻石或微信道具直购参数。 */
export type SdkPaymentOptions = GamePaymentOptions | DouyinDiamondPaymentOptions | WechatGoodsPaymentOptions;

/** 全屏收银期间可用的渠道能力，购买驱动在 requestPayment 回调内使用。 */
export interface ChannelCashier {
    /** 本次支付操作的取消信号。 */
    readonly signal: HttpAbortSignal;
    /** 当前可用的支付系统平台。 */
    readonly platform?: 'android' | 'ios';
    /** 在需要时检查当前渠道登录会话是否有效。 */
    checkSession(): Promise<void>;
    /** 按对应 mode 调起收银台并返回渠道调用结果，权益发放由验单流程处理。 */
    requestPlatformPayment(options: SdkPaymentOptions): Promise<GamePaymentResult>;
}

/** 当前录屏状态及已有录像信息。 */
export interface RecorderSnapshot {
    /** 区分空闲、正在启动、录制中和正在停止。 */
    readonly state: 'idle' | 'starting' | 'recording' | 'stopping';
    /** 开始录制的毫秒时间戳。 */
    readonly startedAtMs: number;
    /** 上次可用录像的路径。 */
    readonly videoPath?: string;
    /** 录屏已记录的持续毫秒数。 */
    readonly durationMs: number;
}

/** 停止录屏的结果。ready 时可使用 videoPath 分享，too_short 时可读取 durationMs 并提示重录。 */
export type RecorderStopResult =
    | { readonly status: 'ready'; readonly videoPath: string; readonly durationMs: number }
    | { readonly status: 'too_short'; readonly durationMs: number };

/** 管理单次录屏、查询状态和分享成品。 */
export interface SdkRecorder {
    /** 读取当前录制状态及录像信息。 */
    snapshot(): RecorderSnapshot;
    /** 发起录制并等待宿主响应，支持取消信号。 */
    start(signal: HttpAbortSignal): Promise<void>;
    /** 请求停止并返回可分享文件或时长不足的结果。 */
    stop(signal: HttpAbortSignal): Promise<RecorderStopResult>;
    /** 按已生成的录像路径调起渠道分享。 */
    shareVideo(videoPath: string, signal: HttpAbortSignal): Promise<void>;
}

/** 表示平台收银界面的返回情况，最终到账由服务端核对。 */
export interface GamePaymentResult {
    /** returned 表示平台已返回，unconfirmed 表示结果尚待核对。 */
    readonly status: 'returned' | 'unconfirmed';
    /** 未确认时可用的失败分类。 */
    readonly failure?: 'cancelled' | 'limited' | 'network' | 'unknown';
    /** 平台提供的原始数字错误码。 */
    readonly errCode?: number;
}

/** 按 kind 区分平台临时代码和第三方渠道用户凭据。 */
export type SdkCredential = PlatformCredential | ChannelCredential;

/** 平台适配器返回的激励广告观看结果。 */
export interface RewardedResult {
    /** 区分完整观看、跳过以及无法确认。 */
    readonly status: 'completed' | 'skipped' | 'unknown';
    /** 渠道报告的完整观看次数。 */
    readonly completedCount: number;
    /** 是否来自模拟广告。 */
    readonly simulated: boolean;
}

/** 控制一个已挂载的横幅广告，窗口关闭时可归还。 */
export interface BannerHandle {
    /** 设置底部可用区域的上沿，值为相对于窗口高度的比例（0 至 1），传 null 隐藏。 */
    setBottomSpace(top: number | null): void;
    /** 移除横幅、宿主监听及占用的广告资源。 */
    dispose(): void | Promise<void>;
}

/** 一次插屏广告展示的回执。 */
export interface InterstitialResult {
    /** 平台是否实际展示了插屏。 */
    readonly shown: boolean;
}

/** 渠道调起分享的结果。 */
export interface ShareResult {
    /** invoked 表示已调起分享入口，后续由用户在平台中操作。 */
    readonly status: 'invoked';
    /** 是否来自预览模拟。 */
    readonly simulated: boolean;
}

/** 游戏启动或再次进入时由平台传入的来源信息。 */
export interface LaunchInfo {
    /** 平台场景值。 */
    readonly scene?: string | number;
    /** 进入链接携带的查询参数。 */
    readonly query: Readonly<Record<string, string>>;
    /** 发起此次进入的来源。 */
    readonly launchFrom?: string;
    /** 平台上报的入口位置。 */
    readonly location?: string;
}

/** 渠道游戏站返回的玩家互动统计。 */
export interface GameStationProgress {
    /** 是否已关注。 */
    readonly followed: boolean;
    /** 点赞数量。 */
    readonly likes: number;
    /** 评论数量。 */
    readonly comments: number;
}

/** 当前运行宿主及是否为预览环境。 */
export interface SdkRuntime {
    /** 已经识别到的实际平台。 */
    readonly platform: GamePlatform;
    /** 是否处于预览模式。 */
    readonly preview: boolean;
}

/** 控制预览模拟器的下一次广告和登录结果，便于验证业务分支。 */
export interface SdkSimulation {
    /** 下次激励视频模拟完成、跳过或错误。 */
    nextAd: 'completed' | 'skipped' | 'error';
    /** 设为 true 让下次登录模拟失败。 */
    failNextLogin: boolean;
}

/** 渠道适配器及辅助组件的初始化、停止与释放接口。 */
export interface SdkLifecycle {
    /** 该适配器的稳定标识。 */
    readonly id: string;
    /** 根据配置初始化，可通过 signal 响应取消。 */
    initialize?(config: GameConfig, signal: HttpAbortSignal): Promise<void>;
    /** 在关闭会话时先停止底层进行中的工作。 */
    stop?(): void | Promise<void>;
    /** 释放底层句柄、事件监听和宿主资源。 */
    dispose?(): void | Promise<void>;
}

/** 实现项目实际支持的渠道能力。上层通过 GameSdk 调用，平台方法可按能力选填。 */
export interface SdkAdapter extends SdkLifecycle {
    /** 预览模拟器的可控结果。manual 表示由 createSdkScenario 的调用句柄逐步推进。 */
    readonly simulation?: SdkSimulation | 'manual';
    /** 取得当前宿主的登录凭据。 */
    login?(signal: HttpAbortSignal): Promise<SdkCredential>;
    /** 动态检查当前能否发起登录。 */
    loginAvailable?(): boolean;
    /** 报告实际收银端的 Android 或 iOS 平台。 */
    paymentPlatform?(): 'android' | 'ios' | undefined;
    /** 当前宿主是否支持渠道支付。 */
    paymentSupported?(): boolean;
    /** 检查支付所需的平台登录状态。 */
    checkPaymentSession?(signal: HttpAbortSignal): Promise<void>;
    /** 按渠道参数唤起道具支付，返回收银界面处理情况。 */
    requestGamePayment?(options: SdkPaymentOptions, signal: HttpAbortSignal): Promise<GamePaymentResult>;
    /** 播放激励视频，实际展示时调用 onShown，结束时报告观看结果。 */
    rewardedVideo?(adUnitId: string, signal: HttpAbortSignal, onShown: () => void): Promise<RewardedResult>;
    /** 加载并展示指定广告位的插屏，展示成功后通知 onShown。 */
    interstitial?(adUnitId: string, signal: HttpAbortSignal, onShown?: () => void): Promise<InterstitialResult>;
    /** 为指定平台广告单元创建横幅控制句柄。 */
    banner?(adUnitId: string): BannerHandle;
    /** 按分享模板和已编码的 query 调起分享。 */
    share?(options: ShareTemplate & { readonly query: string }, signal: HttpAbortSignal): Promise<ShareResult>;
    /** 请求一次短或长设备震动。 */
    vibrate?(kind: 'short' | 'long', signal: HttpAbortSignal): Promise<void>;
    /** 把文本写入系统剪贴板。 */
    setClipboard?(text: string, signal: HttpAbortSignal): Promise<void>;
    /** 读取系统剪贴板文本。 */
    getClipboard?(signal: HttpAbortSignal): Promise<string>;
    /** 查询侧边栏入口是否可用。 */
    checkSidebar?(signal: HttpAbortSignal): Promise<boolean>;
    /** 跳转到游戏侧边栏。 */
    navigateSidebar?(signal: HttpAbortSignal): Promise<void>;
    /** 查询桌面快捷方式状态。 */
    checkShortcut?(signal: HttpAbortSignal): Promise<boolean>;
    /** 请求添加游戏快捷方式。 */
    addShortcut?(signal: HttpAbortSignal): Promise<void>;
    /** 按应用标识打开游戏站。 */
    openGameStation?(appId: string, signal: HttpAbortSignal): Promise<void>;
    /** 读取游戏站互动进度，authorize 指示是否允许发起授权。 */
    getGameStationProgress?(authorize: boolean, signal: HttpAbortSignal): Promise<GameStationProgress>;
    /** 查询小游戏内容订阅状态。 */
    checkFeedSubscription?(signal: HttpAbortSignal): Promise<boolean>;
    /** 向玩家发起内容订阅请求并返回其结果。 */
    requestFeedSubscription?(signal: HttpAbortSignal): Promise<boolean>;
    /** 向渠道报告推荐流内容已准备好。 */
    reportFeedReady?(signal: HttpAbortSignal): Promise<void>;
    /** 保存指定场景和内容的就绪时间供推荐流使用。 */
    storeFeedReadyAt?(scene: number, contentId: string, readyAt: number, signal: HttpAbortSignal): Promise<void>;
    /** 订阅进入或退出推荐流，返回解绑函数。 */
    onFeedStatus?(listener: (status: 'feedEnter' | 'feedExit') => void): () => void;
    /** 可选的录屏与录像分享能力。 */
    recorder?: SdkRecorder;
    /** 打开平台客服会话。 */
    customerService?(signal: HttpAbortSignal): Promise<void>;
    /** 打开宿主文本输入并返回确认的内容。 */
    inputText?(value: string, maxLength: number, signal: HttpAbortSignal): Promise<string>;
    /** 获取首次启动时的平台参数。 */
    launch?(): LaunchInfo;
    /** 获取本次进入前台的平台参数。 */
    enter?(): LaunchInfo;
}

/** 渠道集成工厂装配适配器时可用的配置及宿主能力。 */
export interface SdkIntegrationContext {
    /** 本次运行的渠道配置。 */
    readonly config: GameConfig;
    /** 实际识别到的运行环境。 */
    readonly runtime: SdkRuntime;
    /** 可复用的底层平台适配器。 */
    readonly platform: SdkAdapter;
    /** 在工厂返回前登记附加组件，纳入统一初始化和释放，返回传入实例。 */
    use<T extends SdkLifecycle>(adapter: T): T;
}

/** 根据上下文创建项目自己的渠道适配器，可通过 context.use 登记附属组件。 */
export type SdkIntegrationFactory = (context: SdkIntegrationContext) => SdkAdapter;

/** 自定义平台的识别和适配器工厂。 */
export interface SdkPlatformRegistration {
    /** 唯一的平台标识，用于匹配实际环境。 */
    readonly id: string;
    /** 检测当前环境是否为这个宿主。 */
    isAvailable(): boolean;
    /** 根据配置和运行环境构造该平台适配器。 */
    create(config: GameConfig, runtime: SdkRuntime): SdkAdapter;
}
