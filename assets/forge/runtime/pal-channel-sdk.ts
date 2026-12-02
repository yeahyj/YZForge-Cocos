import type { Disposable } from '../contracts';

import type { PrivacyGate } from './pal-privacy';

import { ChannelSdkSession } from './channel-sdk-session';
import * as sdkOperations from './sdk-operations';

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

    get payments() {
        return this.sdk.payments;
    }

    /** Alias matching grouped `payment` naming alongside `payments`. */
    get payment() {
        return this.sdk.payment;
    }

    get ads() {
        return this.sdk.ads;
    }

    get share() {
        return this.sdk.share;
    }

    get sidebar() {
        return this.sdk.sidebar;
    }

    get shortcut() {
        return this.sdk.shortcut;
    }

    get gameStation() {
        return this.sdk.gameStation;
    }

    get feed() {
        return this.sdk.feed;
    }

    get recorder() {
        return this.sdk.recorder;
    }

    /** Grouped Douyin channel capabilities namespace. */
    get douyin() {
        return this.sdk.douyin;
    }

    get customerService() {
        return this.sdk.customerService;
    }

    get input() {
        return this.sdk.input;
    }

    /** Grouped customer service & safe text input namespace. */
    get service() {
        return this.sdk.service;
    }

    get system() {
        return this.sdk.system;
    }

    /** Alias matching grouped `device` naming alongside `system`. */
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

    constructor(...args: ConstructorParameters<typeof ChannelSdkSession>) {
        this.sdk = new ChannelSdkSession(...args);
    }

    get fullscreenBusy(): boolean {
        return sdkOperations.fullscreenBusy(this.sdk);
    }

    initialize(): Promise<void> {
        return sdkOperations.initialize(this.sdk);
    }

    notifyVisibility(visible: boolean): void {
        return sdkOperations.notifyVisibility(this.sdk, visible);
    }

    inspect() {
        return sdkOperations.inspect(this.sdk);
    }

    dispose(): void {
        return sdkOperations.dispose(this.sdk);
    }

    close(): Promise<void> {
        return sdkOperations.close(this.sdk);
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
    type MiguPaymentOptions,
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
