import type { Disposable } from '../contracts';

import type { PrivacyGate } from './pal-privacy';

import {
    IapRecoveryMachine,
    type IapRecoveryMachineOptions,
    type IapPlatformDriver,
    type CashierInvokeResult,
} from './iap-recovery';
import type { ChannelCashier } from './sdk-contracts';
import { ChannelSdkSession } from './channel-sdk-session';
import { close, dispose, fullscreenBusy, initialize, inspect, notifyVisibility } from './sdk-operations';

export type { ChannelCashier };
type SessionArgs = ConstructorParameters<typeof ChannelSdkSession>;
export interface GameSdkOptions {
    readonly config: SessionArgs[0];
    readonly runtime: SessionArgs[1];
    readonly owner: SessionArgs[2];
    readonly adapter: SessionArgs[3];
    readonly clock: SessionArgs[4]['clock'];
    readonly audio?: SessionArgs[4]['audio'];
    readonly integrations?: SessionArgs[5];
    readonly privacy?: SessionArgs[6];
}
export interface ChannelPurchaseDriver extends Pick<
    IapPlatformDriver,
    'queryUnfinishedTransactions' | 'finishTransaction'
> {
    requestPayment(orderId: string, productId: string, cashier: ChannelCashier): Promise<CashierInvokeResult>;
}

/**
 * Unified Forge Next Channel SDK Facade.
 * Zero engine (`cc`) dependencies; all async and event subscriptions bind deterministically to `ScopeContract`.
 */
export class GameSdk implements Disposable {
    private readonly sdk: ChannelSdkSession;

    get capabilities() {
        return this.sdk.capabilities;
    }

    get simulation() {
        return this.sdk.simulation;
    }

    get auth() {
        return this.sdk.auth;
    }

    createPurchases<T, P>(
        options: Omit<IapRecoveryMachineOptions<T, P>, 'driver'> & { readonly driver: ChannelPurchaseDriver },
    ): IapRecoveryMachine<T, P> {
        return new IapRecoveryMachine({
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
        });
    }

    get ads() {
        return this.sdk.ads;
    }

    get share() {
        return this.sdk.share;
    }

    /** Grouped Douyin channel capabilities namespace. */
    get douyin() {
        return this.sdk.douyin;
    }

    /** Grouped customer service & safe text input namespace. */
    get service() {
        return this.sdk.service;
    }

    get device() {
        return this.sdk.device;
    }

    get lifecycle() {
        return this.sdk.lifecycle;
    }

    get config() {
        return this.sdk.config;
    }

    get runtime() {
        return this.sdk.runtime;
    }

    constructor(options: GameSdkOptions);
    constructor(...args: SessionArgs);
    constructor(...args: [GameSdkOptions] | SessionArgs) {
        if (args.length === 1) {
            const { config, runtime, owner, adapter, clock, audio, integrations, privacy } = args[0];
            this.sdk = new ChannelSdkSession(config, runtime, owner, adapter, { clock, audio }, integrations, privacy);
        } else this.sdk = new ChannelSdkSession(...args);
    }

    get fullscreenBusy(): boolean {
        return fullscreenBusy(this.sdk);
    }

    initialize(): Promise<void> {
        return initialize(this.sdk);
    }

    notifyVisibility(visible: boolean): void {
        return notifyVisibility(this.sdk, visible);
    }

    inspect() {
        return inspect(this.sdk);
    }

    dispose(): void {
        return dispose(this.sdk);
    }

    close(): Promise<void> {
        return close(this.sdk);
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
} from './sdk-contracts';
export { resolveSdkRuntime } from './sdk-lifecycle';
export {
    type AdWindow,
    type MiniGameBanner,
    type MiniGameVideo,
    type MiniGameRecorder,
    createInterstitial,
    bannerPosition,
    createBanner,
} from './channel-ads';
export type { MiniGameSdkHost } from './minigame-host';
export { createMiniGameSdkAdapter } from './minigame-adapter';
export { createMockSdkAdapter, createPlatformSdkAdapter } from './sdk-platforms';
