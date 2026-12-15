import type { HttpAbortSignal } from './http';
import { type DouyinDiamondPaymentOptions, type GamePaymentOptions, SdkError } from './sdk-contracts.ts';
import type { AdWindow, MiniGameBanner, MiniGameRecorder, MiniGameVideo } from './channel-ads';

// 小游戏宿主回调与渠道能力检测。

/** 小游戏回调式 API 的成功和失败出口。 */
export interface CallbackOptions<T> {
    /** 收到宿主成功结果时调用。 */
    success(value: T): void;
    /** 收到宿主的错误描述和可选错误码时调用。 */
    fail(error: { errMsg?: string; errCode?: number; errNo?: number }): void;
}

/** 微信或抖音小游戏传给适配器的宿主对象。按实际能力提供方法，业务通过 GameSdk 使用这些能力。 */
export interface MiniGameSdkHost {
    /** 请求平台登录，成功时取得临时码或匿名码。 */
    login?(options: CallbackOptions<{ code?: string; anonymousCode?: string }> & { force?: boolean }): void;
    /** 使用微信签名道具订单调起收银台。 */
    requestMidasPaymentGameItem?(
        options: { signData: string; paySig: string; signature: string } & CallbackOptions<unknown>,
    ): void;
    /** 检查当前平台登录会话是否仍有效。 */
    checkSession?(options: CallbackOptions<unknown>): void;
    /** 使用游戏支付参数调起宿主收银。 */
    requestGamePayment?(options: GamePaymentOptions & CallbackOptions<unknown>): void;
    /** 调用抖音宿主的客服入口，按传入的渠道参数打开对应会话。 */
    openAwemeCustomerService?(
        options: Omit<DouyinDiamondPaymentOptions, 'mode' | 'platform'> & CallbackOptions<unknown>,
    ): void;
    /** 按广告单元编号创建插屏。 */
    createInterstitialAd?(options: { adUnitId: string }): MiniGameVideo;
    /** 按广告单元及初始布局创建横幅。 */
    createBannerAd?(options: { adUnitId: string; style: { left: number; top: number; width: number } }): MiniGameBanner;
    /** 读取当前宿主窗口大小及安全区。 */
    getWindowInfo?(): AdWindow;
    /** 登记窗口尺寸变化回调。 */
    onWindowResize?(callback: () => void): void;
    /** 解除窗口尺寸变化回调。 */
    offWindowResize?(callback: () => void): void;
    /** 登记设备方向变化回调。 */
    onDeviceOrientationChange?(callback: () => void): void;
    /** 解除设备方向变化回调。 */
    offDeviceOrientationChange?(callback: () => void): void;
    /** 读取平台、SDK 版本和窗口信息。 */
    getSystemInfoSync?(): AdWindow & { platform?: string; SDKVersion?: string; appName?: string };
    /** 创建激励视频广告实例。 */
    createRewardedVideoAd?(options: { adUnitId: string }): MiniGameVideo;
    /** 按分享内容唤起宿主分享入口。 */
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
    /** 登记玩家触发平台分享时提供分享内容的回调。 */
    onShareAppMessage?(callback: () => { title: string; imageUrl?: string; query?: string }): void;
    /** 解除平台分享内容回调。 */
    offShareAppMessage?(callback: () => { title: string; imageUrl?: string; query?: string }): void;
    /** 触发指定强度的短震动。 */
    vibrateShort?(options: CallbackOptions<unknown> & { type?: 'heavy' | 'medium' | 'light' }): void;
    /** 触发长震动。 */
    vibrateLong?(options: CallbackOptions<unknown>): void;
    /** 把文本写入宿主剪贴板。 */
    setClipboardData?(options: CallbackOptions<unknown> & { data: string }): void;
    /** 通过宿主回调获取剪贴板文本。 */
    getClipboardData?(options: CallbackOptions<{ data: string }>): void;
    /** 按能力名查询此宿主是否支持。 */
    canIUse?(api: string): boolean;
    /** 监听小游戏进入前台。 */
    onShow?(callback: (value: unknown) => void): void;
    /** 解除前台监听。 */
    offShow?(callback: (value: unknown) => void): void;
    /** 查询侧边栏场景是否存在。 */
    checkScene?(options: CallbackOptions<{ isExist: boolean }> & { scene: 'sidebar' }): void;
    /** 跳转到指定宿主场景。 */
    navigateToScene?(options: CallbackOptions<unknown> & { scene: 'sidebar' }): void;
    /** 检查桌面快捷方式是否存在或需要更新。 */
    checkShortcut?(options: CallbackOptions<{ status?: { exist?: boolean; needUpdate?: boolean } }>): void;
    /** 向玩家请求添加桌面快捷方式。 */
    addShortcut?(options: CallbackOptions<unknown>): void;
    /** 按 appId 和路径跳转到目标小程序。 */
    navigateToMiniProgram?(options: CallbackOptions<unknown> & { appId: string; path: string }): void;
    /** 请求游戏站等指定权限。 */
    authorize?(options: CallbackOptions<unknown> & { scope: 'scope.gameClub' }): void;
    /** 读取当前授权设置。 */
    getSetting?(options: CallbackOptions<{ authSetting?: Record<string, boolean> }>): void;
    /** 按指定数据项读取游戏站互动进度。 */
    getGameClubData?(
        options: CallbackOptions<{
            data: { followDate?: string; todayLikeCount?: number; todayCommentCount?: number };
        }>,
    ): void;
    /** 查看推荐流玩法订阅状态。 */
    checkFeedSubscribeStatus?(options: CallbackOptions<{ status: boolean }> & { type: 'play'; allScene: true }): void;
    /** 向玩家请求推荐流玩法订阅。 */
    requestFeedSubscribe?(options: CallbackOptions<{ success: boolean }> & { type: 'play'; allScene: true }): void;
    /** 监听推荐流进入、退出等事件。 */
    onFeedStatusChange?(listener: (event: { type: string }) => void): void;
    /** 解除推荐流事件监听。 */
    offFeedStatusChange?(listener: (event: { type: string }) => void): void;
    /** 将指定内容及就绪时间交给推荐流宿主。 */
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
    /** 向宿主报告场景内容就绪。 */
    reportScene?(options: CallbackOptions<unknown> & { sceneId: 7001 }): void;
    /** 取得宿主的录屏管理器。 */
    getGameRecorderManager?(): MiniGameRecorder;
    /** 打开小游戏客服会话。 */
    openCustomerServiceConversation?(options: CallbackOptions<unknown> & { type: 3 }): void;
    /** 调起系统键盘并传入初始文本及长度限制。 */
    showKeyboard?(
        options: CallbackOptions<unknown> & {
            defaultValue: string;
            maxLength: number;
            multiple: false;
            confirmHold: false;
            confirmType: 'done';
        },
    ): void;
    /** 收起系统键盘。 */
    hideKeyboard?(options: CallbackOptions<unknown>): void;
    /** 订阅输入确认事件以取得最终文本。 */
    onKeyboardComplete?(callback: (value: { value: string }) => void): void;
    /** 移除输入确认回调。 */
    offKeyboardComplete?(callback: (value: { value: string }) => void): void;
    /** 读取首次启动携带的场景或查询参数。 */
    getLaunchOptionsSync?(): unknown;
    /** 读取本次进入前台携带的参数。 */
    getEnterOptionsSync?(): unknown;
    /** 取得当前小程序账号信息，包括可用的 appId。 */
    getAccountInfoSync?(): { miniProgram?: { appId?: string } };
}

/** 将小游戏的成功和失败回调封装为可等待的结果，并响应取消信号。 */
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

/** 根据抖音宿主当前提供的能力判断能否打开客服。 */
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

/** 判断抖音宿主是否提供可用的快捷方式能力。 */
export function supportsDouyinShortcut(host: MiniGameSdkHost): boolean {
    if (typeof host.addShortcut !== 'function') return false;
    const appName = host.getSystemInfoSync?.().appName;
    if (typeof appName === 'string' && appName.length > 0) return /^(douyin|douyin_lite|aweme_hotsoon)$/i.test(appName);
    return true;
}

/** 根据当前宿主及支付能力识别可用的抖音支付系统平台。 */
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
