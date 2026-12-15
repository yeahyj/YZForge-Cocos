import type { Disposable } from '../contracts';

import type { PrivacyGate } from './pal-privacy';

import {
    IapRecoveryMachine,
    type IapRecoveryMachineOptions,
    type IapPlatformDriver,
    type CashierInvokeResult,
} from './iap-recovery.ts';
import type { ChannelCashier } from './sdk-contracts';
import { ChannelSdkSession } from './channel-sdk-session.ts';

export type { ChannelCashier };
/** 渠道依赖类型与内部构造参数保持同源。 */
type SessionArgs = ConstructorParameters<typeof ChannelSdkSession>;
/** 创建游戏渠道会话的依赖，推荐用命名字段装配。 */
export interface GameSdkOptions {
    /** 启动时选定的渠道配置。 */
    readonly config: SessionArgs[0];
    /** 识别后的实际运行环境。 */
    readonly runtime: SessionArgs[1];
    /** 整个渠道会话的作用域。 */
    readonly owner: SessionArgs[2];
    /** 对接实际平台或预览模拟的适配器。 */
    readonly adapter: SessionArgs[3];
    /** 控制广告与渠道操作时间的时钟。 */
    readonly clock: SessionArgs[4]['clock'];
    /** 展示全屏视频时用于暂停游戏音频。 */
    readonly audio?: SessionArgs[4]['audio'];
    /** 按配置标识提供项目自定义的集成工厂。 */
    readonly integrations?: SessionArgs[5];
    /** 受保护的登录、支付、设备信息操作使用的隐私授权入口。 */
    readonly privacy?: SessionArgs[6];
}
/** 接入统一收银台的支付驱动，并提供未完成交易查询和渠道确认能力。 */
export interface ChannelPurchaseDriver extends Pick<
    IapPlatformDriver,
    'queryUnfinishedTransactions' | 'finishTransaction'
> {
    /** 用原订单号、商品号与当前已取得的 cashier 发起支付，返回支付票据、取消或待核对状态。 */
    requestPayment(orderId: string, productId: string, cashier: ChannelCashier): Promise<CashierInvokeResult>;
}

/** 游戏代码访问渠道登录、广告、分享与支付的入口。先 await initialize()，再把页面或会话的作用域传给对应方法。 */
export class GameSdk implements Disposable {
    private readonly sdk: ChannelSdkSession;

    /** 当前渠道与配置声明的可用能力，可用于决定是否显示入口。 */
    get capabilities() {
        return this.sdk.capabilities;
    }

    /** 预览模拟器提供的测试控制项，真实宿主可能没有。 */
    get simulation() {
        return this.sdk.simulation;
    }

    /** 登录入口。用 auth.available() 判断当前可用性，await auth.login(owner) 取凭据。 */
    get auth() {
        return this.sdk.auth;
    }

    /** 为指定账本和收款人创建支付恢复流程，购买与广告共用全屏互斥。应用启动时可再调用 recoverPendingOrders。 */
    createPurchases<T, P>(
        options: Omit<IapRecoveryMachineOptions<T, P>, 'driver'> & { readonly driver: ChannelPurchaseDriver },
    ): IapRecoveryMachine<T, P> {
        const { sdk } = this;
        return new IapRecoveryMachine(
            {
                ...options,
                privacy: options.privacy ?? this.sdk.privacy,
                driver: {
                    queryUnfinishedTransactions: () => options.driver.queryUnfinishedTransactions(),
                    finishTransaction: (orderId, token) => options.driver.finishTransaction(orderId, token),
                    presentCashier: (use) =>
                        this.sdk.presentCashier((cashier) =>
                            use((orderId, productId) => options.driver.requestPayment(orderId, productId, cashier)),
                        ),
                },
            },
            {
                get closed() {
                    return sdk.operations.isClosed || sdk.owner.disposed;
                },
                track(task) {
                    void sdk.calls.track(task, 'iap');
                },
            },
        );
    }

    /**
     * 广告入口。showRewarded 等待观看结果，mountBanner 返回可设置预留空间的横幅句柄。
     *
     * @example
     * ```ts
     * const result = await sdk.ads.showRewarded('rewarded', session.scope);
     * if (result.status === 'completed') onVideoCompleted();
     * ```
     */
    get ads() {
        return this.sdk.ads;
    }

    /** 分享入口。open 接受配置模板名、查询字段和调用方作用域。 */
    get share() {
        return this.sdk.share;
    }

    /** 抖音专有操作，包括侧边栏、桌面快捷方式、游戏站、推荐流和录屏。 */
    get douyin() {
        return this.sdk.douyin;
    }

    /** 平台客服会话与宿主文本输入入口。 */
    get service() {
        return this.sdk.service;
    }

    /** 设备震动与剪贴板读写入口。 */
    get device() {
        return this.sdk.device;
    }

    /** 读取启动及进入参数，订阅前台和后台事件。 */
    get lifecycle() {
        return this.sdk.lifecycle;
    }

    /** 创建此会话时选用的渠道配置。 */
    get config() {
        return this.sdk.config;
    }

    /** 实际平台及预览标记。 */
    get runtime() {
        return this.sdk.runtime;
    }

    /** 使用带名称的配置和宿主依赖创建会话。 */
    constructor({ config, runtime, owner, adapter, clock, audio, integrations, privacy }: GameSdkOptions) {
        this.sdk = new ChannelSdkSession(config, runtime, owner, adapter, { clock, audio }, integrations, privacy);
    }

    /** 全屏广告或收银流程当前是否占用。 */
    get fullscreenBusy(): boolean {
        return this.sdk.fullscreen.busy;
    }

    /** 初始化已登记的适配器，完成后才能使用需要就绪状态的渠道能力。 */
    initialize(): Promise<void> {
        return this.sdk.operations.initialize();
    }

    /** 宿主前后台切换时通知渠道会话，更新横幅与生命周期订阅。 */
    notifyVisibility(visible: boolean): void {
        return this.sdk.operations.notifyVisibility(visible);
    }

    /** 查看初始化阶段、平台能力、模拟及全屏占用情况。 */
    inspect() {
        const sdk = this.sdk;
        return Object.freeze({
            phase: sdk.operations.phase,
            integration: sdk.config.sdk.integration,
            targetPlatform: sdk.config.platform,
            runtime: sdk.runtime,
            capabilities: sdk.capabilities,
            simulated: !!sdk.adapter.simulation,
            visible: sdk.visible,
            privacy: sdk.privacy?.status.peek() ?? null,
            fullscreen: sdk.fullscreen.inspect(),
            rewarded: sdk.rewarded.state.peek(),
            requests: sdk.calls.inspect(),
            banners: sdk.banners.inspect(),
            lastRewardedCompletedAt: sdk.lastRewardedCompletedAt,
        });
    }

    /** 启动关闭过程，适用于同步作用域清理。 */
    dispose(): void {
        return this.sdk.operations.dispose();
    }

    /** 等待在途操作收尾并释放适配器。需要确认清理完成时使用。 */
    close(): Promise<void> {
        return this.sdk.operations.close();
    }
}

export type { PrivacyGate };
export {
    type GamePlatform,
    type JsonValue,
    type GameSelection,
    type ShareTemplate,
    type GameConfig,
    freezeGameConfig,
    standaloneGameConfig,
    SdkError,
    type PlatformCredential,
    type ChannelCredential,
    type GamePaymentOptions,
    type DouyinDiamondPaymentOptions,
    type WechatGoodsPaymentOptions,
    type SdkPaymentOptions,
    type RecorderSnapshot,
    type RecorderStopResult,
    type SdkRecorder,
    type GamePaymentResult,
    type SdkCredential,
    type RewardedResult,
    type BannerHandle,
    type InterstitialResult,
    type ShareResult,
    type LaunchInfo,
    type GameStationProgress,
    type SdkRuntime,
    type SdkSimulation,
    type SdkLifecycle,
    type SdkAdapter,
    type SdkIntegrationContext,
    type SdkIntegrationFactory,
    type SdkPlatformRegistration,
} from './sdk-contracts.ts';
export { resolveSdkRuntime } from './sdk-lifecycle.ts';
export {
    type AdWindow,
    type MiniGameBanner,
    type MiniGameVideo,
    type MiniGameRecorder,
    createInterstitial,
    bannerPosition,
    createBanner,
} from './channel-ads.ts';
export type { MiniGameSdkHost } from './minigame-host';
export { createMiniGameSdkAdapter } from './minigame-adapter.ts';
export {
    createMockSdkAdapter,
    createPlatformSdkAdapter,
    createSdkScenario,
    type SdkScenarioCall,
} from './sdk-platforms.ts';
