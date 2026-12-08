import { channelRewardedAds, type RewardedAdController } from './rewarded-ads';
import type { AudioEngineContract, ClockDriver, PrivacyGateContract, ScopeContract } from '../contracts';
import {
    type BannerHandle,
    type GameConfig,
    type ChannelCashier,
    type GameStationProgress,
    type InterstitialResult,
    type LaunchInfo,
    type RecorderSnapshot,
    type RecorderStopResult,
    type SdkAdapter,
    type SdkCredential,
    SdkError,
    type SdkIntegrationFactory,
    type SdkLifecycle,
    type SdkRuntime,
    type SdkSimulation,
    type ShareResult,
} from './sdk-contracts';
import { emptyLaunch, type Subscription } from './sdk-lifecycle';
import * as sdkInvocation from './sdk-invocation';
import * as sdkScheduling from './sdk-scheduling';
import * as sdkOperations from './sdk-operations';

/** 渠道会话的内部实现。游戏代码从 GameSdk 访问同一组登录、支付、广告和生命周期入口。 */
export class ChannelSdkSession {
    /** 根据适配器及注册配置计算出的能力清单。 */
    readonly capabilities: Readonly<{
        /** 渠道是否提供登录接口，调用时可再用 auth.available() 查询实时可用性。 */
        auth: boolean;
        /** 当前配置是否具备激励视频能力，展示前还会核对具体广告位。 */
        rewardedVideo: boolean;
        /** 当前配置是否可展示插屏。 */
        interstitial: boolean;
        /** 当前配置是否可创建横幅广告。 */
        banner: boolean;
        /** 是否提供分享接口且已登记分享模板。 */
        share: boolean;
        /** 是否提供设备震动能力。 */
        vibrate: boolean;
        /** 是否支持读取剪贴板。 */
        clipboardRead: boolean;
        /** 是否支持写入剪贴板。 */
        clipboardWrite: boolean;
        /** 是否同时提供侧边栏查询与跳转。 */
        sidebar: boolean;
        /** 是否具备添加桌面快捷方式的入口。 */
        shortcut: boolean;
        /** 是否能打开游戏站。 */
        gameStation: boolean;
        /** 是否能读取游戏站的互动进度。 */
        gameStationTasks: boolean;
        /** 是否具备推荐流订阅的查询和申请能力。 */
        feedSubscription: boolean;
        /** 是否能向宿主报告推荐流已就绪。 */
        feedReady: boolean;
        /** 是否能保存推荐流内容的就绪时间。 */
        feedStore: boolean;
        /** 是否可使用渠道录屏。 */
        recorder: boolean;
        /** 是否能打开平台客服入口。 */
        customerService: boolean;
        /** 是否能通过宿主键盘完成文本输入。 */
        safeTextInput: boolean;
    }>;
    /** 预览时可改变广告和登录结果的控制项。 */
    readonly simulation?: SdkSimulation;
    readonly rewarded: RewardedAdController; // 本会话共用的激励广告控制器。
    readonly adapter: SdkAdapter; // 最终选定的渠道适配器。
    readonly adapters: readonly SdkLifecycle[]; // 按装配顺序保存的平台及第三方组件，用于统一初始化和清理。
    initialization?: Promise<void>; // 已经开始的初始化任务，供重复初始化请求共享。
    closingPromise?: Promise<void>; // 关闭会话及释放后端的任务。
    stoppingPromise?: Promise<number>; // 通知适配器停止并统计错误的任务。
    phase: 'idle' | 'starting' | 'ready' | 'failed' | 'closed' = 'idle'; // 会话目前的初始化、就绪或关闭阶段。
    videoBusy = false; // 全屏广告或收银台是否已经占用展示位置。
    visible = true; // 宿主最近一次通知的前台可见状态。
    lastRewardedCompletedAt = 0; // 最近完整观看激励广告的毫秒时间戳。
    lastEntryTime = Date.now(); // 最近进入前台的毫秒时间戳。
    readonly inFlightPhysical = new Set<Promise<void>>(); // 仍在宿主执行的底层任务，关闭时等待其收尾。
    readonly activeOperations = new Set<(reason: unknown) => void>(); // 可因会话关闭而取消的业务操作。
    readonly banners = new Set<{ refresh(): void }>(); // 需要在全屏显示和前后台变化后刷新位置或可见性的横幅。
    readonly showListeners = new Set<Subscription<(launch: LaunchInfo) => void>>(); // 当前有效的前台监听登记。
    readonly hideListeners = new Set<Subscription<() => void>>(); // 当前有效的后台监听登记。
    /** 查询能否登录，并在作用域内取得凭据。 */
    readonly auth = {
        /** 当前渠道能提供登录且此刻可调起时返回 true。 */
        available: (): boolean => !!this.adapter.login && (this.adapter.loginAvailable?.() ?? true),
        /** 在调用方作用域内登录，返回平台临时代码或渠道凭据。交给业务服务端换取登录状态。 */
        login: (owner: ScopeContract): Promise<SdkCredential> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.auth.login');
                if (!this.adapter.login) throw sdkScheduling.unsupported('登录');
                return this.adapter.login(signal);
            }),
    };

    /** 独占使用全屏收银台，回调结束后释放占用并刷新横幅。 */
    presentCashier<T>(action: (cashier: ChannelCashier) => Promise<T>): Promise<T> {
        return sdkInvocation.invoke(
            this,
            this.owner,
            async (signal) => {
                this.privacy?.assertConsented('sdk.payment.request');
                if (this.videoBusy) throw new SdkError('SDK_BUSY', '已有全屏操作正在进行');
                this.videoBusy = true;
                try {
                    sdkScheduling.refreshBanners(this);
                    return await action({
                        signal,
                        platform: this.adapter.paymentPlatform?.(),
                        checkSession: () => {
                            if (!this.adapter.checkPaymentSession) throw sdkScheduling.unsupported('支付登录校验');
                            return this.adapter.checkPaymentSession(signal);
                        },
                        requestPlatformPayment: (options) => {
                            if (!this.adapter.requestGamePayment || this.adapter.paymentSupported?.() !== true)
                                throw sdkScheduling.unsupported('道具直购');
                            return this.adapter.requestGamePayment(options, signal);
                        },
                    });
                } finally {
                    this.videoBusy = false;
                    sdkScheduling.refreshBanners(this);
                }
            },
            300000,
        );
    }

    /** 挂载横幅、展示插屏或激励视频。 */
    readonly ads = {
        /** 用配置中的广告位名挂载横幅，随后用 setBottomSpace 指定可展示区域。作用域结束时卸载。 */
        mountBanner: (placement: string, owner: ScopeContract): BannerHandle => {
            sdkScheduling.assertActiveScope(owner);
            sdkScheduling.assertActiveScope(this.owner);
            if (this.phase !== 'ready') throw new SdkError('SDK_NOT_READY', 'SDK 尚未就绪');
            if (!this.adapter.banner) throw sdkScheduling.unsupported('Banner');
            const id = this.config.sdk.ads[placement];
            if (!id) throw new SdkError('SDK_NOT_CONFIGURED', `广告位未配置：${placement}`);
            const native = this.adapter.banner(id);
            let top: number | null = null;
            let disposed = false;
            const entry = {
                refresh: () => native.setBottomSpace(!disposed && this.visible && !this.videoBusy ? top : null),
            };
            this.banners.add(entry);
            let detachOwner = () => {};
            let detachApp = () => {};
            let cleaning: Promise<void> | undefined;
            const disposeBanner = () => {
                if (cleaning) return cleaning;
                disposed = true;
                this.banners.delete(entry);
                detachOwner();
                detachApp();
                cleaning = Promise.resolve().then(() => native.dispose());
                return cleaning;
            };
            const cancel = () => {
                top = null;
                entry.refresh();
                void disposeBanner().catch(() => {});
            };
            detachOwner = owner.onDispose(cancel);
            detachApp = this.owner.onDispose(cancel);
            return {
                setBottomSpace: (value) => {
                    if (disposed) return;
                    top = value !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
                    entry.refresh();
                },
                dispose: disposeBanner,
            };
        },
        /** 打开指定广告位的全屏插屏，等待关闭后读取 shown。与其他全屏操作共用占用状态。 */
        showInterstitial: (placement: string, owner: ScopeContract): Promise<InterstitialResult> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => {
                    this.privacy?.assertConsented('sdk.ads.interstitial');
                    if (!this.adapter.interstitial) throw sdkScheduling.unsupported('插屏');
                    if (this.videoBusy) throw new SdkError('SDK_BUSY', '已有全屏广告正在加载或展示');
                    const id = this.config.sdk.ads[placement];
                    if (!id) throw new SdkError('SDK_NOT_CONFIGURED', `广告位未配置：${placement}`);
                    this.videoBusy = true;
                    sdkScheduling.refreshBanners(this);
                    return Promise.resolve()
                        .then(() => this.adapter.interstitial!(id, signal))
                        .finally(() => {
                            this.videoBusy = false;
                            sdkScheduling.refreshBanners(this);
                        });
                },
                Math.max(180000, this.config.sdk.timeoutMs),
            ),
        /** 打开指定激励广告并等待结果。status 为 completed 时才可进入业务奖励流程。 */
        showRewarded: async (placement: string, owner: ScopeContract) => {
            const result = await this.rewarded.show(placement, owner);
            if (result.status === 'completed') this.lastRewardedCompletedAt = Date.now();
            return result;
        },
    };

    /** 按模板和查询参数发起分享。 */
    readonly share = {
        /** 按配置模板名分享。query 传原始键值，由 SDK 编码，返回值表示已调起渠道分享。 */
        open: (template: string, query: Readonly<Record<string, string>>, owner: ScopeContract): Promise<ShareResult> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                const adapter = this.adapter;
                if (!adapter.share) throw sdkScheduling.unsupported('分享');
                const content = Object.prototype.hasOwnProperty.call(this.config.sdk.share, template)
                    ? this.config.sdk.share[template]
                    : undefined;
                if (!content) throw new SdkError('SDK_NOT_CONFIGURED', `分享模板未配置：${template}`);
                const encoded = Object.entries(query)
                    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
                    .join('&');
                return adapter.share({ ...content, query: encoded }, signal);
            }),
    };

    private readonly sidebar = {
        /** 检查抖音侧边栏入口是否可用。 */
        check: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => this.adapter.checkSidebar?.(signal) ?? Promise.resolve(false),
            ),
        /** 调起宿主的侧边栏跳转，owner 控制本次等待。 */
        enter: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.navigateSidebar) throw sdkScheduling.unsupported('侧边栏');
                return this.adapter.navigateSidebar(signal);
            }),
        /** 根据本次进入参数判断玩家是否从侧边栏返回游戏。 */
        returned: (): boolean => {
            const info = this.lifecycle.getEnterOptions();
            return (
                this.runtime.platform === 'douyin' &&
                info.launchFrom === 'homepage' &&
                (info.location === 'sidebar_card' || info.location === 'homepage_expand')
            );
        },
    };

    private readonly shortcut = {
        /** 查询玩家是否已添加可用的桌面快捷方式。 */
        check: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => this.adapter.checkShortcut?.(signal) ?? Promise.resolve(false),
            ),
        /** 请求宿主展示添加快捷方式的入口。 */
        add: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.addShortcut) throw sdkScheduling.unsupported('桌面快捷方式');
                return this.adapter.addShortcut(signal);
            }),
    };

    private readonly gameStation = {
        /** 打开配置对应的游戏站。 */
        open: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.openGameStation) throw sdkScheduling.unsupported('小游戏站');
                return this.adapter.openGameStation(this.config.platformAppId, signal);
            }),
        /** 查询关注、点赞和评论进度；authorize 控制是否可主动请求授权。 */
        progress: (authorize: boolean, owner: ScopeContract): Promise<GameStationProgress> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.getGameStationProgress) throw sdkScheduling.unsupported('小游戏站任务');
                return this.adapter.getGameStationProgress(authorize, signal);
            }),
    };

    private readonly feed = {
        /** 根据平台场景判断此次进入是否来自推荐流。 */
        isEntry: (launch: LaunchInfo): boolean =>
            this.runtime.platform === 'douyin' && String(launch.scene ?? '').endsWith('3041'),
        /** 监听推荐流进入和退出，订阅随 owner 解除。 */
        onStatus: (listener: (status: 'feedEnter' | 'feedExit') => void, owner: ScopeContract): void => {
            sdkScheduling.assertActiveScope(owner);
            const off = this.adapter.onFeedStatus?.(listener);
            if (off) owner.onDispose(off);
        },
        /** 保存指定场景与内容的就绪时间，供宿主推荐流读取。 */
        storeReadyAt: (scene: number, contentId: string, readyAt: number, owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.storeFeedReadyAt) throw sdkScheduling.unsupported('直玩场景托管');
                return this.adapter.storeFeedReadyAt(scene, contentId, readyAt, signal);
            }),
        /** 查询玩家当前是否已订阅。 */
        subscribed: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.checkFeedSubscription) throw sdkScheduling.unsupported('直玩订阅');
                return this.adapter.checkFeedSubscription(signal);
            }),
        /** 调起推荐流订阅请求，返回玩家是否同意。 */
        subscribe: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.requestFeedSubscription) throw sdkScheduling.unsupported('直玩订阅');
                return this.adapter.requestFeedSubscription(signal);
            }),
        /** 通知宿主当前推荐流内容已可展示。 */
        reportReady: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.reportFeedReady) throw sdkScheduling.unsupported('推荐流直玩');
                return this.adapter.reportFeedReady(signal);
            }),
    };

    private readonly recorder = {
        /** 读取录屏状态、时长和可用文件路径。 */
        snapshot: (): RecorderSnapshot =>
            this.adapter.recorder?.snapshot() ?? Object.freeze({ state: 'idle', startedAtMs: 0, durationMs: 0 }),
        /** 开始录屏，等待平台确认开始。 */
        start: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.recorder) throw sdkScheduling.unsupported('录屏分享');
                return this.adapter.recorder.start(signal);
            }),
        /** 停止录屏。ready 时用 videoPath 分享，too_short 时可提示重录。 */
        stop: (owner: ScopeContract): Promise<RecorderStopResult> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.recorder) throw sdkScheduling.unsupported('录屏分享');
                return this.adapter.recorder.stop(signal);
            }),
        /** 将一次已完成录制的本地视频路径交给宿主分享。 */
        shareVideo: (videoPath: string, owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(
                this,
                owner,
                (signal) => {
                    if (!this.adapter.recorder) throw sdkScheduling.unsupported('录屏分享');
                    if (!videoPath.trim()) throw new SdkError('SDK_INPUT_INVALID', '录屏文件路径无效');
                    return this.adapter.recorder.shareVideo(videoPath, signal);
                },
                180000,
            ),
    };
    /** 访问抖音侧边栏、快捷方式、游戏站、推荐流和录屏。 */
    readonly douyin = Object.freeze({
        /** 查询并进入侧边栏，或识别玩家是否由侧边栏返回。 */
        sidebar: this.sidebar,
        /** 查询和添加桌面快捷方式。 */
        shortcut: this.shortcut,
        /** 打开游戏站或读取玩家互动进度。 */
        gameStation: this.gameStation,
        /** 管理推荐流的进入来源、订阅状态和内容就绪通知。 */
        feed: this.feed,
        /** 开始、停止和分享录屏，也可查询当前录制状态。 */
        recorder: this.recorder,
    });

    private readonly customerService = {
        /** 在受支持的渠道调起客服会话。 */
        open: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.customerService) throw sdkScheduling.unsupported('客服');
                return this.adapter.customerService(signal);
            }),
    };

    private readonly input = {
        /** 打开宿主文本输入，传初始值和长度上限，等待玩家确认后的文字。 */
        text: (value: string, maxLength: number, owner: ScopeContract): Promise<string> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => {
                    if (!Number.isSafeInteger(maxLength) || maxLength < 1 || maxLength > 200) {
                        throw new SdkError('SDK_INPUT_INVALID', '输入长度无效');
                    }
                    if (!this.adapter.inputText) throw sdkScheduling.unsupported('安全文本输入');
                    return this.adapter.inputText(value, maxLength, signal);
                },
                180000,
            ),
    };
    /** 打开客服或调用宿主文本输入。 */
    readonly service = Object.freeze({
        /** 打开平台客服的入口。 */
        customerService: this.customerService,
        /** 调起宿主文本输入的入口。 */
        input: this.input,
    });

    /** 请求震动、读取或写入剪贴板。 */
    readonly device = {
        /** 发出短或长震动，默认短震动。 */
        vibrate: (owner: ScopeContract, kind: 'short' | 'long' = 'short'): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                const adapter = this.adapter;
                if (!adapter.vibrate) throw sdkScheduling.unsupported('震动');
                return adapter.vibrate(kind, signal);
            }),
        /** 检查隐私授权后将文本写入系统剪贴板。 */
        setClipboard: (text: string, owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.device.setClipboard');
                const adapter = this.adapter;
                if (!adapter.setClipboard) throw sdkScheduling.unsupported('写入剪贴板');
                return adapter.setClipboard(text, signal);
            }),
        /** 检查隐私授权后读取系统剪贴板文字。 */
        getClipboard: (owner: ScopeContract): Promise<string> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.device.getClipboard');
                const adapter = this.adapter;
                if (!adapter.getClipboard) throw sdkScheduling.unsupported('读取剪贴板');
                return adapter.getClipboard(signal);
            }),
    };

    /** 读取进入参数并管理前后台监听。 */
    readonly lifecycle = {
        /** 读取本次进入游戏前台所记录的毫秒时间戳。 */
        getEnterTime: (): number => this.lastEntryTime,
        /** 读取游戏首次启动时的来源与查询参数。 */
        getLaunchOptions: (): LaunchInfo => this.platformAdapter.launch?.() ?? emptyLaunch(),
        /** 读取本次进入游戏的来源与查询参数；宿主未单独提供时沿用启动参数。 */
        getEnterOptions: (): LaunchInfo => this.platformAdapter.enter?.() ?? this.lifecycle.getLaunchOptions(),
        /** 监听回到前台并接收此次进入参数，返回解绑函数，owner 释放也会解绑。 */
        onShow: (callback: (launch: LaunchInfo) => void, owner: ScopeContract): (() => void) =>
            sdkInvocation.subscribe(this, this.showListeners, callback, owner),
        /** 监听进入后台，返回解绑函数，owner 释放也会解绑。 */
        onHide: (callback: () => void, owner: ScopeContract): (() => void) =>
            sdkInvocation.subscribe(this, this.hideListeners, callback, owner),
    };
    /** 装配当前渠道配置和各平台适配器，将整次会话绑定到 owner。 */
    constructor(
        readonly config: GameConfig,
        readonly runtime: SdkRuntime,
        public readonly owner: ScopeContract,
        public readonly platformAdapter: SdkAdapter,
        services: { readonly clock: ClockDriver; readonly audio?: AudioEngineContract },
        integrations: Readonly<Record<string, SdkIntegrationFactory>> = {},
        public readonly privacy?: PrivacyGateContract,
    ) {
        const instances = new Set<SdkLifecycle>([platformAdapter]);
        owner.onDispose(() => {
            sdkOperations.dispose(this);
        });
        const id = runtime.preview && config.previewMockSdk ? 'platform' : config.sdk.integration;
        let assembling = true;
        try {
            if (id !== 'platform' && !Object.prototype.hasOwnProperty.call(integrations, id)) {
                throw new SdkError('SDK_INTEGRATION_MISSING', `渠道接入实现未登记：${id}`);
            }
            this.adapter =
                id === 'platform'
                    ? platformAdapter
                    : integrations[id]({
                          config,
                          runtime,
                          platform: platformAdapter,
                          use: <T extends SdkLifecycle>(adapter: T): T => {
                              if (!assembling) {
                                  throw new SdkError('SDK_ASSEMBLY_CLOSED', '请在工厂返回前登记 SDK 依赖');
                              }
                              instances.add(adapter);
                              return adapter;
                          },
                      });
            instances.add(this.adapter);
        } finally {
            assembling = false;
        }
        this.adapters = Array.from(instances);
        this.simulation = this.adapter.simulation;
        this.rewarded = channelRewardedAds(this, services.clock, services.audio);
        this.capabilities = Object.freeze({
            auth: !!this.adapter.login,
            interstitial: !!this.adapter.interstitial && !!config.sdk.ads.interstitial,
            banner: !!this.adapter.banner && !!config.sdk.ads.banner,
            rewardedVideo:
                !!this.adapter.rewardedVideo &&
                (!!this.adapter.simulation || Object.values(config.sdk.ads).some(Boolean)),
            share: !!this.adapter.share && Object.keys(config.sdk.share).length > 0,
            vibrate: !!this.adapter.vibrate,
            clipboardRead: !!this.adapter.getClipboard,
            clipboardWrite: !!this.adapter.setClipboard,
            sidebar: !!this.adapter.checkSidebar && !!this.adapter.navigateSidebar,
            shortcut: !!this.adapter.addShortcut,
            gameStation: !!this.adapter.openGameStation,
            gameStationTasks: !!this.adapter.getGameStationProgress,
            feedReady: !!this.adapter.reportFeedReady,
            feedStore: !!this.adapter.storeFeedReadyAt,
            feedSubscription: !!this.adapter.checkFeedSubscription && !!this.adapter.requestFeedSubscription,
            recorder: !!this.adapter.recorder,
            customerService: !!this.adapter.customerService,
            safeTextInput: !!this.adapter.inputText,
        });
    }
}
