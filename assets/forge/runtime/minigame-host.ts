import type { HttpAbortSignal } from './http';
import { type DouyinDiamondPaymentOptions, type GamePaymentOptions, SdkError } from './sdk-contracts';
import type { AdWindow, MiniGameBanner, MiniGameRecorder, MiniGameVideo } from './channel-ads';

/* ============================================================================
 * Platform, Mini-Game (WeChat / Douyin), and Preview Mock SDK Adapters
 * ========================================================================== */

export interface CallbackOptions<T> {
    success(value: T): void;
    fail(error: { errMsg?: string; errCode?: number; errNo?: number }): void;
}

export interface MiniGameSdkHost {
    login?(options: CallbackOptions<{ code?: string; anonymousCode?: string }> & { force?: boolean }): void;
    requestMidasPaymentGameItem?(
        options: { signData: string; paySig: string; signature: string } & CallbackOptions<unknown>,
    ): void;
    checkSession?(options: CallbackOptions<unknown>): void;
    requestGamePayment?(options: GamePaymentOptions & CallbackOptions<unknown>): void;
    openAwemeCustomerService?(
        options: Omit<DouyinDiamondPaymentOptions, 'mode' | 'platform'> & CallbackOptions<unknown>,
    ): void;
    createInterstitialAd?(options: { adUnitId: string }): MiniGameVideo;
    createBannerAd?(options: { adUnitId: string; style: { left: number; top: number; width: number } }): MiniGameBanner;
    getWindowInfo?(): AdWindow;
    onWindowResize?(callback: () => void): void;
    offWindowResize?(callback: () => void): void;
    onDeviceOrientationChange?(callback: () => void): void;
    offDeviceOrientationChange?(callback: () => void): void;
    getSystemInfoSync?(): AdWindow & { platform?: string; SDKVersion?: string; appName?: string };
    createRewardedVideoAd?(options: { adUnitId: string }): MiniGameVideo;
    shareAppMessage?(
        options: {
            title: string;
            imageUrl?: string;
            query?: string;
            channel?: 'video';
            videoTopics?: readonly string[];
            hashtag_list?: readonly string[];
            extra?: {
                videoPath: string;
                video_title?: string;
                videoTopics?: readonly string[];
                hashtag_list?: readonly string[];
            };
        } & Partial<CallbackOptions<unknown>>,
    ): void;
    onShareAppMessage?(callback: () => { title: string; imageUrl?: string; query?: string }): void;
    offShareAppMessage?(callback: () => { title: string; imageUrl?: string; query?: string }): void;
    vibrateShort?(options: CallbackOptions<unknown> & { type?: 'heavy' | 'medium' | 'light' }): void;
    vibrateLong?(options: CallbackOptions<unknown>): void;
    setClipboardData?(options: CallbackOptions<unknown> & { data: string }): void;
    getClipboardData?(options: CallbackOptions<{ data: string }>): void;
    canIUse?(api: string): boolean;
    onShow?(callback: (value: unknown) => void): void;
    offShow?(callback: (value: unknown) => void): void;
    checkScene?(options: CallbackOptions<{ isExist: boolean }> & { scene: 'sidebar' }): void;
    navigateToScene?(options: CallbackOptions<unknown> & { scene: 'sidebar' }): void;
    checkShortcut?(options: CallbackOptions<{ status?: { exist?: boolean; needUpdate?: boolean } }>): void;
    addShortcut?(options: CallbackOptions<unknown>): void;
    navigateToMiniProgram?(options: CallbackOptions<unknown> & { appId: string; path: string }): void;
    authorize?(options: CallbackOptions<unknown> & { scope: 'scope.gameClub' }): void;
    getSetting?(options: CallbackOptions<{ authSetting?: Record<string, boolean> }>): void;
    getGameClubData?(
        options: CallbackOptions<{
            data: { followDate?: string; todayLikeCount?: number; todayCommentCount?: number };
        }>,
    ): void;
    checkFeedSubscribeStatus?(options: CallbackOptions<{ status: boolean }> & { type: 'play'; allScene: true }): void;
    requestFeedSubscribe?(options: CallbackOptions<{ success: boolean }> & { type: 'play'; allScene: true }): void;
    onFeedStatusChange?(listener: (event: { type: string }) => void): void;
    offFeedStatusChange?(listener: (event: { type: string }) => void): void;
    storeFeedData?(
        options: CallbackOptions<unknown> & {
            scene: number;
            contentID: string;
            leftValue: 'timeStampMs';
            operator: '>=';
            rightValue: string;
            status: 1;
        },
    ): void;
    reportScene?(options: CallbackOptions<unknown> & { sceneId: 7001 }): void;
    getGameRecorderManager?(): MiniGameRecorder;
    openCustomerServiceConversation?(options: CallbackOptions<unknown> & { type: 3 }): void;
    showKeyboard?(
        options: CallbackOptions<unknown> & {
            defaultValue: string;
            maxLength: number;
            multiple: false;
            confirmHold: false;
            confirmType: 'done';
        },
    ): void;
    hideKeyboard?(options: CallbackOptions<unknown>): void;
    onKeyboardComplete?(callback: (value: { value: string }) => void): void;
    offKeyboardComplete?(callback: (value: { value: string }) => void): void;
    getLaunchOptionsSync?(): unknown;
    getEnterOptionsSync?(): unknown;
    getAccountInfoSync?(): { miniProgram?: { appId?: string } };
}

export function callbackCall<T>(signal: HttpAbortSignal, action: (callbacks: CallbackOptions<T>) => void): Promise<T> {
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
        let done = false;
        let detach = () => {};
        const finish = (success: boolean, result: unknown) => {
            if (done) return;
            done = true;
            detach();
            if (success) resolve(result as T);
            else reject(result);
        };
        detach = signal.onAbort((reason) => finish(false, reason));
        if (done) {
            detach();
            return;
        }
        try {
            action({
                success: (value) => finish(true, value),
                fail: (error) =>
                    finish(
                        false,
                        new SdkError(
                            'SDK_PLATFORM_ERROR',
                            `平台调用失败（${error?.errCode ?? error?.errNo ?? 'unknown'}）`,
                        ),
                    ),
            });
        } catch (error) {
            finish(false, error);
        }
    });
}

function versionAtLeast(actual: string, minimum: string): boolean {
    const left = actual.split('.').map((part) => Number.parseInt(part, 10) || 0);
    const right = minimum.split('.').map((part) => Number.parseInt(part, 10) || 0);
    const length = Math.max(left.length, right.length);
    for (let i = 0; i < length; i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff > 0;
    }
    return true;
}

export function supportsDouyinCustomerService(host: MiniGameSdkHost): boolean {
    if (!host.openCustomerServiceConversation) return false;
    const sdkVersion = host.getSystemInfoSync?.().SDKVersion;
    if (typeof sdkVersion === 'string' && sdkVersion.length > 0 && !versionAtLeast(sdkVersion, '3.41.0')) return false;
    if (!host.canIUse) return true;
    return (
        host.canIUse('openCustomerServiceConversation') === true ||
        host.canIUse('openCustomerServiceConversation.type.3') === true
    );
}

export function supportsDouyinShortcut(host: MiniGameSdkHost): boolean {
    if (typeof host.addShortcut !== 'function') return false;
    const appName = host.getSystemInfoSync?.().appName;
    if (typeof appName === 'string' && appName.length > 0) return /^(douyin|douyin_lite|aweme_hotsoon)$/i.test(appName);
    return true;
}

export function resolveDouyinPaymentPlatform(host: MiniGameSdkHost): 'android' | 'ios' | undefined {
    if (typeof host.checkSession !== 'function') return undefined;
    const os = (host.getSystemInfoSync?.().platform ?? '').toLowerCase();
    if (
        os === 'android' &&
        typeof host.requestGamePayment === 'function' &&
        host.canIUse?.('requestGamePayment.object.goodType') === true
    ) {
        return 'android';
    }
    if (
        os.includes('ios') &&
        typeof host.openAwemeCustomerService === 'function' &&
        host.canIUse?.('openAwemeCustomerService.object.goodType') === true
    ) {
        return 'ios';
    }
    return undefined;
}
