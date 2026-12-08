import { ForgeError } from '../core/errors';
import type { HttpAbortSignal } from './http';

/** Stable platform identifier; built-in web/wechat/douyin/native plus project-registered custom hosts. */
export type GamePlatform = string;

/** SDK parameters use serializable JSON data only. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** Channel and app version resolved from startup settings. */
export interface GameSelection {
    readonly appVersion: string;
    readonly channel: string;
}

/** Reusable share template; dynamic query parameters are passed at call time. */
export interface ShareTemplate {
    readonly title: string;
    readonly topic?: string;
    readonly imageUrl?: string;
}

/** Read-only runtime channel & endpoint snapshot for the active preview or build. */
export interface GameConfig {
    readonly appVersion: string;
    readonly channel: string;
    readonly channelName: string;
    readonly platform: GamePlatform;
    readonly buildTargets: readonly string[];
    readonly platformAppId: string;
    readonly configHash: string;
    readonly endpoints: {
        readonly apiBaseUrl: string;
        readonly resourceBaseUrl: string;
        readonly commonResourceBaseUrl?: string;
        readonly remoteConfigUrl?: string;
    };
    readonly sdk: {
        readonly integration: string;
        readonly ads: Readonly<Record<string, string>>;
        readonly share: Readonly<Record<string, ShareTemplate>>;
        readonly parameters: Readonly<Record<string, JsonValue>>;
        readonly timeoutMs: number;
    };
    readonly previewMockSdk: boolean;
}

/** Deep-freezes a JSON snapshot so business code cannot mutate endpoints or channels at runtime. */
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

/** Offline default configuration for standalone usage and unit tests. */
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

/** Stable SDK error taxonomy; preserves error codes without carrying auth codes or session tokens. */
export class SdkError extends ForgeError {
    constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
        super(code, message, details);
        this.name = 'SdkError';
    }
}

export interface PlatformCredential {
    readonly kind: 'platform';
    readonly provider: string;
    readonly code?: string;
    readonly anonymousCode?: string;
    readonly simulated: boolean;
}

export interface ChannelCredential {
    readonly kind: 'channel';
    readonly provider: string;
    readonly userId: string;
    readonly token: string;
    readonly extra?: Readonly<Record<string, JsonValue>>;
    readonly simulated: boolean;
}

export interface GamePaymentOptions {
    readonly mode: 'game';
    readonly env: 0;
    readonly goodType: 2;
    readonly orderAmount: number;
    readonly goodName: string;
    readonly currencyType: 'CNY';
    readonly platform: 'android';
    readonly zoneId: string;
    readonly customId: string;
    readonly extraInfo: string;
}

export interface DouyinDiamondPaymentOptions {
    readonly mode: 'douyin-diamond';
    readonly goodType: 2;
    readonly orderAmount: number;
    readonly goodName: string;
    readonly currencyType: 'DIAMOND';
    readonly platform: 'ios';
    readonly zoneId: string;
    readonly customId: string;
    readonly extraInfo: string;
}

export interface WechatGoodsPaymentOptions {
    readonly mode: 'wechat-goods';
    readonly orderAmount: number;
    readonly signData: string;
    readonly paySig: string;
    readonly signature: string;
}
export type SdkPaymentOptions = GamePaymentOptions | DouyinDiamondPaymentOptions | WechatGoodsPaymentOptions;

/** Scoped native operations available while a channel owns the full-screen cashier. */
export interface ChannelCashier {
    readonly signal: HttpAbortSignal;
    readonly platform?: 'android' | 'ios';
    checkSession(): Promise<void>;
    requestPlatformPayment(options: SdkPaymentOptions): Promise<GamePaymentResult>;
}

export interface RecorderSnapshot {
    readonly state: 'idle' | 'starting' | 'recording' | 'stopping';
    readonly startedAtMs: number;
    readonly videoPath?: string;
    readonly durationMs: number;
}

export type RecorderStopResult =
    | { readonly status: 'ready'; readonly videoPath: string; readonly durationMs: number }
    | { readonly status: 'too_short'; readonly durationMs: number };

export interface SdkRecorder {
    snapshot(): RecorderSnapshot;
    start(signal: HttpAbortSignal): Promise<void>;
    stop(signal: HttpAbortSignal): Promise<RecorderStopResult>;
    shareVideo(videoPath: string, signal: HttpAbortSignal): Promise<void>;
}

export interface GamePaymentResult {
    readonly status: 'returned' | 'unconfirmed';
    readonly failure?: 'cancelled' | 'limited' | 'network' | 'unknown';
    readonly errCode?: number;
}

export type SdkCredential = PlatformCredential | ChannelCredential;

export interface RewardedResult {
    readonly status: 'completed' | 'skipped' | 'unknown';
    readonly completedCount: number;
    readonly simulated: boolean;
}

export interface BannerHandle {
    setBottomSpace(top: number | null): void;
    dispose(): void | Promise<void>;
}

export interface InterstitialResult {
    readonly shown: boolean;
}

export interface ShareResult {
    readonly status: 'invoked';
    readonly simulated: boolean;
}

export interface LaunchInfo {
    readonly scene?: string | number;
    readonly query: Readonly<Record<string, string>>;
    readonly launchFrom?: string;
    readonly location?: string;
}

export interface GameStationProgress {
    readonly followed: boolean;
    readonly likes: number;
    readonly comments: number;
}

export interface SdkRuntime {
    readonly platform: GamePlatform;
    readonly preview: boolean;
}

export interface SdkSimulation {
    nextAd: 'completed' | 'skipped' | 'error';
    failNextLogin: boolean;
}

export interface SdkLifecycle {
    readonly id: string;
    initialize?(config: GameConfig, signal: HttpAbortSignal): Promise<void>;
    stop?(): void | Promise<void>;
    dispose?(): void | Promise<void>;
}

export interface SdkAdapter extends SdkLifecycle {
    readonly simulation?: SdkSimulation;
    login?(signal: HttpAbortSignal): Promise<SdkCredential>;
    loginAvailable?(): boolean;
    paymentPlatform?(): 'android' | 'ios' | undefined;
    paymentSupported?(): boolean;
    checkPaymentSession?(signal: HttpAbortSignal): Promise<void>;
    requestGamePayment?(options: SdkPaymentOptions, signal: HttpAbortSignal): Promise<GamePaymentResult>;
    rewardedVideo?(adUnitId: string, signal: HttpAbortSignal, onShown: () => void): Promise<RewardedResult>;
    interstitial?(adUnitId: string, signal: HttpAbortSignal): Promise<InterstitialResult>;
    banner?(adUnitId: string): BannerHandle;
    share?(options: ShareTemplate & { readonly query: string }, signal: HttpAbortSignal): Promise<ShareResult>;
    vibrate?(kind: 'short' | 'long', signal: HttpAbortSignal): Promise<void>;
    setClipboard?(text: string, signal: HttpAbortSignal): Promise<void>;
    getClipboard?(signal: HttpAbortSignal): Promise<string>;
    checkSidebar?(signal: HttpAbortSignal): Promise<boolean>;
    navigateSidebar?(signal: HttpAbortSignal): Promise<void>;
    checkShortcut?(signal: HttpAbortSignal): Promise<boolean>;
    addShortcut?(signal: HttpAbortSignal): Promise<void>;
    openGameStation?(appId: string, signal: HttpAbortSignal): Promise<void>;
    getGameStationProgress?(authorize: boolean, signal: HttpAbortSignal): Promise<GameStationProgress>;
    checkFeedSubscription?(signal: HttpAbortSignal): Promise<boolean>;
    requestFeedSubscription?(signal: HttpAbortSignal): Promise<boolean>;
    reportFeedReady?(signal: HttpAbortSignal): Promise<void>;
    storeFeedReadyAt?(scene: number, contentId: string, readyAt: number, signal: HttpAbortSignal): Promise<void>;
    onFeedStatus?(listener: (status: 'feedEnter' | 'feedExit') => void): () => void;
    recorder?: SdkRecorder;
    customerService?(signal: HttpAbortSignal): Promise<void>;
    inputText?(value: string, maxLength: number, signal: HttpAbortSignal): Promise<string>;
    launch?(): LaunchInfo;
    enter?(): LaunchInfo;
}

export interface SdkIntegrationContext {
    readonly config: GameConfig;
    readonly runtime: SdkRuntime;
    readonly platform: SdkAdapter;
    use<T extends SdkLifecycle>(adapter: T): T;
}

export type SdkIntegrationFactory = (context: SdkIntegrationContext) => SdkAdapter;

export interface SdkPlatformRegistration {
    readonly id: string;
    isAvailable(): boolean;
    create(config: GameConfig, runtime: SdkRuntime): SdkAdapter;
}
