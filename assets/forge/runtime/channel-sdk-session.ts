import type { PrivacyGateContract, ScopeContract } from '../contracts';

import {
    type BannerHandle,
    type GameConfig,
    type GamePaymentResult,
    type GameStationProgress,
    type InterstitialResult,
    type LaunchInfo,
    type RecorderSnapshot,
    type RecorderStopResult,
    type RewardedResult,
    type SdkAdapter,
    type SdkCredential,
    SdkError,
    type SdkIntegrationFactory,
    type SdkLifecycle,
    type SdkPaymentOptions,
    type SdkRuntime,
    type SdkSimulation,
    type ShareResult,
} from './sdk-contracts';
import { emptyLaunch, type Subscription } from './sdk-lifecycle';
import * as sdkInvocation from './sdk-invocation';
import * as sdkScheduling from './sdk-scheduling';
import * as sdkOperations from './sdk-operations';

export class ChannelSdkSession {
    readonly capabilities: Readonly<{
        auth: boolean;
        rewardedVideo: boolean;
        interstitial: boolean;
        banner: boolean;
        share: boolean;
        vibrate: boolean;
        clipboardRead: boolean;
        clipboardWrite: boolean;
        sidebar: boolean;
        shortcut: boolean;
        gameStation: boolean;
        gameStationTasks: boolean;
        feedSubscription: boolean;
        feedReady: boolean;
        feedStore: boolean;
        recorder: boolean;
        customerService: boolean;
        safeTextInput: boolean;
    }>;

    readonly simulation?: SdkSimulation;

    readonly adapter: SdkAdapter;

    readonly adapters: readonly SdkLifecycle[];

    initialization?: Promise<void>;

    closingPromise?: Promise<void>;

    stoppingPromise?: Promise<number>;

    phase: 'idle' | 'starting' | 'ready' | 'failed' | 'closed' = 'idle';

    videoBusy = false;

    visible = true;

    lastRewardedCompletedAt = 0;

    lastEntryTime = Date.now();

    readonly inFlightPhysical = new Set<Promise<void>>();

    readonly activeOperations = new Set<(reason: unknown) => void>();

    readonly banners = new Set<{ refresh(): void }>();

    readonly showListeners = new Set<Subscription<(launch: LaunchInfo) => void>>();

    readonly hideListeners = new Set<Subscription<() => void>>();

    readonly auth = {
        available: (): boolean => !!this.adapter.login && (this.adapter.loginAvailable?.() ?? true),
        login: (owner: ScopeContract): Promise<SdkCredential> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.auth.login');
                if (!this.adapter.login) throw sdkScheduling.unsupported('登录');
                return this.adapter.login(signal);
            }),
    };

    readonly payments = {
        platform: (): 'android' | 'ios' | undefined =>
            this.adapter.paymentPlatform?.() ?? (this.payments.supported() ? 'android' : undefined),
        supported: (): boolean => this.adapter.paymentSupported?.() === true,
        checkSession: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.payment.checkSession');
                if (!this.adapter.checkPaymentSession) throw sdkScheduling.unsupported('支付登录校验');
                return this.adapter.checkPaymentSession(signal);
            }),
        request: (options: SdkPaymentOptions, owner: ScopeContract): Promise<GamePaymentResult> =>
            sdkInvocation.invoke(
                this,
                owner,
                async (signal) => {
                    this.privacy?.assertConsented('sdk.payment.request');
                    if (!this.payments.supported() || !this.adapter.requestGamePayment) {
                        throw sdkScheduling.unsupported('道具直购');
                    }
                    if (this.videoBusy) throw new SdkError('SDK_BUSY', '已有全屏操作正在进行');
                    this.videoBusy = true;
                    sdkScheduling.refreshBanners(this);
                    try {
                        return await this.adapter.requestGamePayment(options, signal);
                    } finally {
                        this.videoBusy = false;
                        sdkScheduling.refreshBanners(this);
                    }
                },
                300000,
            ),
    };

    /** Alias matching grouped `payment` naming alongside `payments`. */
    readonly payment = this.payments;

    readonly ads = {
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
        showRewarded: (placement: string, owner: ScopeContract): Promise<RewardedResult> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => {
                    this.privacy?.assertConsented('sdk.ads.rewarded');
                    const adapter = this.adapter;
                    if (!adapter.rewardedVideo) throw sdkScheduling.unsupported('激励视频');
                    if (this.videoBusy) throw new SdkError('SDK_BUSY', '已有全屏广告正在加载或展示');
                    const adUnitId = Object.prototype.hasOwnProperty.call(this.config.sdk.ads, placement)
                        ? this.config.sdk.ads[placement]
                        : '';
                    if (!adUnitId && !adapter.simulation) {
                        throw new SdkError('SDK_NOT_CONFIGURED', `广告位未配置：${placement}`);
                    }
                    this.videoBusy = true;
                    sdkScheduling.refreshBanners(this);
                    try {
                        return adapter
                            .rewardedVideo(adUnitId, signal)
                            .then((result) => {
                                if (result.status === 'completed') this.lastRewardedCompletedAt = Date.now();
                                return result;
                            })
                            .finally(() => {
                                this.videoBusy = false;
                                sdkScheduling.refreshBanners(this);
                            });
                    } catch (error) {
                        this.videoBusy = false;
                        sdkScheduling.refreshBanners(this);
                        throw error;
                    }
                },
                Math.max(180000, this.config.sdk.timeoutMs),
            ),
    };

    readonly share = {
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

    readonly sidebar = {
        check: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => this.adapter.checkSidebar?.(signal) ?? Promise.resolve(false),
            ),
        enter: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.navigateSidebar) throw sdkScheduling.unsupported('侧边栏');
                return this.adapter.navigateSidebar(signal);
            }),
        returned: (): boolean => {
            const info = this.lifecycle.getEnterOptions();
            return (
                this.runtime.platform === 'douyin' &&
                info.launchFrom === 'homepage' &&
                (info.location === 'sidebar_card' || info.location === 'homepage_expand')
            );
        },
    };

    readonly shortcut = {
        check: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(
                this,
                owner,
                (signal) => this.adapter.checkShortcut?.(signal) ?? Promise.resolve(false),
            ),
        add: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.addShortcut) throw sdkScheduling.unsupported('桌面快捷方式');
                return this.adapter.addShortcut(signal);
            }),
    };

    readonly gameStation = {
        open: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.openGameStation) throw sdkScheduling.unsupported('小游戏站');
                return this.adapter.openGameStation(this.config.platformAppId, signal);
            }),
        progress: (authorize: boolean, owner: ScopeContract): Promise<GameStationProgress> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.getGameStationProgress) throw sdkScheduling.unsupported('小游戏站任务');
                return this.adapter.getGameStationProgress(authorize, signal);
            }),
    };

    readonly feed = {
        isEntry: (launch: LaunchInfo): boolean =>
            this.runtime.platform === 'douyin' && String(launch.scene ?? '').endsWith('3041'),
        onStatus: (listener: (status: 'feedEnter' | 'feedExit') => void, owner: ScopeContract): void => {
            sdkScheduling.assertActiveScope(owner);
            const off = this.adapter.onFeedStatus?.(listener);
            if (off) owner.onDispose(off);
        },
        storeReadyAt: (scene: number, contentId: string, readyAt: number, owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.storeFeedReadyAt) throw sdkScheduling.unsupported('直玩场景托管');
                return this.adapter.storeFeedReadyAt(scene, contentId, readyAt, signal);
            }),
        subscribed: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.checkFeedSubscription) throw sdkScheduling.unsupported('直玩订阅');
                return this.adapter.checkFeedSubscription(signal);
            }),
        subscribe: (owner: ScopeContract): Promise<boolean> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.requestFeedSubscription) throw sdkScheduling.unsupported('直玩订阅');
                return this.adapter.requestFeedSubscription(signal);
            }),
        reportReady: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                if (!this.adapter.reportFeedReady) throw sdkScheduling.unsupported('推荐流直玩');
                return this.adapter.reportFeedReady(signal);
            }),
    };

    readonly recorder = {
        snapshot: (): RecorderSnapshot =>
            this.adapter.recorder?.snapshot() ?? Object.freeze({ state: 'idle', startedAtMs: 0, durationMs: 0 }),
        start: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.recorder) throw sdkScheduling.unsupported('录屏分享');
                return this.adapter.recorder.start(signal);
            }),
        stop: (owner: ScopeContract): Promise<RecorderStopResult> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.recorder) throw sdkScheduling.unsupported('录屏分享');
                return this.adapter.recorder.stop(signal);
            }),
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

    /** Grouped Douyin channel capabilities namespace. */
    readonly douyin = Object.freeze({
        sidebar: this.sidebar,
        shortcut: this.shortcut,
        gameStation: this.gameStation,
        feed: this.feed,
        recorder: this.recorder,
    });

    readonly customerService = {
        open: (owner: ScopeContract): Promise<void> =>
            sdkInvocation.invokeImmediate(this, owner, (signal) => {
                if (!this.adapter.customerService) throw sdkScheduling.unsupported('客服');
                return this.adapter.customerService(signal);
            }),
    };

    readonly input = {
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

    /** Grouped customer service & safe text input namespace. */
    readonly service = Object.freeze({
        customerService: this.customerService,
        input: this.input,
    });

    readonly system = {
        vibrate: (owner: ScopeContract, kind: 'short' | 'long' = 'short'): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                const adapter = this.adapter;
                if (!adapter.vibrate) throw sdkScheduling.unsupported('震动');
                return adapter.vibrate(kind, signal);
            }),
        setClipboard: (text: string, owner: ScopeContract): Promise<void> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.device.setClipboard');
                const adapter = this.adapter;
                if (!adapter.setClipboard) throw sdkScheduling.unsupported('写入剪贴板');
                return adapter.setClipboard(text, signal);
            }),
        getClipboard: (owner: ScopeContract): Promise<string> =>
            sdkInvocation.invoke(this, owner, (signal) => {
                this.privacy?.assertConsented('sdk.device.getClipboard');
                const adapter = this.adapter;
                if (!adapter.getClipboard) throw sdkScheduling.unsupported('读取剪贴板');
                return adapter.getClipboard(signal);
            }),
    };

    /** Alias matching grouped `device` naming alongside `system`. */
    readonly device = this.system;

    readonly lifecycle = {
        getEnterTime: (): number => this.lastEntryTime,
        getLaunchOptions: (): LaunchInfo => this.platformAdapter.launch?.() ?? emptyLaunch(),
        getEnterOptions: (): LaunchInfo => this.platformAdapter.enter?.() ?? this.lifecycle.getLaunchOptions(),
        onShow: (callback: (launch: LaunchInfo) => void, owner: ScopeContract): (() => void) =>
            sdkInvocation.subscribe(this, this.showListeners, callback, owner),
        onHide: (callback: () => void, owner: ScopeContract): (() => void) =>
            sdkInvocation.subscribe(this, this.hideListeners, callback, owner),
    };

    constructor(
        readonly config: GameConfig,
        readonly runtime: SdkRuntime,
        public readonly owner: ScopeContract,
        public readonly platformAdapter: SdkAdapter,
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
