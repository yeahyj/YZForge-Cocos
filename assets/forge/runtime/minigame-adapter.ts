import { createDiscoveryFeatures } from './minigame-discovery.ts';
import { ForgeError } from '../core/errors.ts';
import {
    type GameConfig,
    type GamePaymentResult,
    type LaunchInfo,
    type PlatformCredential,
    type SdkAdapter,
    SdkError,
} from './sdk-contracts.ts';
import {
    callbackCall,
    type CallbackOptions,
    type MiniGameSdkHost,
    resolveDouyinPaymentPlatform,
    supportsDouyinCustomerService,
} from './minigame-host.ts';
import { createDouyinRecorder } from './douyin-recorder.ts';
import { createBanner, createInterstitial, createRewardedVideo } from './channel-ads.ts';

function launchInfo(value: unknown): LaunchInfo {
    const input =
        value && typeof value === 'object'
            ? (value as { scene?: unknown; query?: unknown; launch_from?: unknown; location?: unknown })
            : {};
    const query: Record<string, string> = {};
    if (input.query && typeof input.query === 'object') {
        for (const [key, item] of Object.entries(input.query)) {
            if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
            if (typeof item === 'string' || typeof item === 'number') query[key] = String(item);
        }
    }
    return Object.freeze({
        scene: typeof input.scene === 'number' || typeof input.scene === 'string' ? input.scene : undefined,
        query: Object.freeze(query),
        ...(typeof input.launch_from === 'string' ? { launchFrom: input.launch_from } : {}),
        ...(typeof input.location === 'string' ? { location: input.location } : {}),
    });
}

/** 将微信或抖音的宿主对象适配为统一 SDK，按平台实际提供的接口暴露能力。 */
export function createMiniGameSdkAdapter(platform: 'wechat' | 'douyin', host: MiniGameSdkHost): SdkAdapter {
    const activeVideos = new Set<() => Promise<void>>();
    const activePayments = new Set<() => void>();
    const paymentPlatform = () =>
        platform === 'douyin'
            ? resolveDouyinPaymentPlatform(host)
            : host.getSystemInfoSync?.().platform === 'android' && host.requestMidasPaymentGameItem && host.checkSession
              ? 'android'
              : undefined;
    const early =
        platform === 'douyin'
            ? (
                  globalThis as typeof globalThis & {
                      __forgeDouyinLaunch?: { latest: unknown };
                  }
              ).__forgeDouyinLaunch
            : undefined;
    let latest: unknown;
    const shown = (value: unknown) => {
        latest = value;
    };
    if (platform === 'douyin' && !early && host.onShow && host.offShow) host.onShow(shown);

    let cancelInput: (() => void) | undefined;
    let keyboardClosing = false;
    let shareTitle = '';
    let shareTopic = '';
    let passiveShareHandler: (() => { title: string; imageUrl?: string; query?: string }) | undefined;
    const recorderBinding =
        platform === 'douyin'
            ? createDouyinRecorder(host, () => ({ title: shareTitle, topic: shareTopic }))
            : undefined;

    let adCleanupFailed = false;
    let stopping: Promise<void> | undefined;
    const stop = () =>
        (stopping ??= Promise.resolve().then(async () => {
            let failed = false;
            const releases = [
                () => {
                    if (platform === 'douyin' && !early && host.onShow) host.offShow?.(shown);
                },
                () => {
                    if (passiveShareHandler) host.offShareAppMessage?.(passiveShareHandler);
                },
                () => recorderBinding?.stop(),
                () => cancelInput?.(),
                ...activePayments,
            ];
            for (const release of releases) {
                try {
                    release();
                } catch {
                    failed = true;
                }
            }
            passiveShareHandler = undefined;
            await Promise.allSettled(Array.from(activeVideos, (cancel) => cancel()));
            if (adCleanupFailed) throw new SdkError('SDK_AD_CLEANUP_FAILED', '广告实例未能完整清理');
            if (failed) throw new SdkError('SDK_CLEANUP_FAILED', '小游戏宿主资源清理失败');
        }));

    const adapter: SdkAdapter = {
        id: platform,
        interstitial: host.createInterstitialAd
            ? (id, signal, onShown) => {
                  if (adCleanupFailed) throw new SdkError('SDK_AD_CLEANUP_FAILED', '上一个广告未能完整清理');
                  return createInterstitial(
                      () => host.createInterstitialAd!({ adUnitId: id }),
                      signal,
                      activeVideos,
                      () => {
                          adCleanupFailed = true;
                      },
                      onShown,
                  );
              }
            : undefined,
        banner:
            host.createBannerAd && (host.getWindowInfo || host.getSystemInfoSync)
                ? (id) => createBanner(id, host)
                : undefined,
        initialize: (config: GameConfig) => {
            const actualId = host.getAccountInfoSync?.().miniProgram?.appId;
            if (config.platformAppId && actualId && actualId !== config.platformAppId) {
                return Promise.reject(new SdkError('SDK_APP_ID_MISMATCH', '实际平台 AppID 与当前渠道配置不一致'));
            }
            const defaultShare = config.sdk.share.default;
            shareTitle = defaultShare?.title ?? '';
            shareTopic = defaultShare?.topic ?? '';
            if (
                platform === 'douyin' &&
                host.onShareAppMessage &&
                host.offShareAppMessage &&
                defaultShare &&
                !passiveShareHandler
            ) {
                passiveShareHandler = () => {
                    const enterQuery = adapter.enter?.().query ?? {};
                    const encoded = Object.entries(enterQuery)
                        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
                        .join('&');
                    return {
                        title: defaultShare.title,
                        ...(defaultShare.imageUrl ? { imageUrl: defaultShare.imageUrl } : {}),
                        ...(encoded ? { query: encoded } : {}),
                    };
                };
                host.onShareAppMessage(passiveShareHandler);
            }
            return Promise.resolve();
        },
        stop,
        dispose: stop,
        launch: () => launchInfo(host.getLaunchOptionsSync?.()),
        enter: () =>
            launchInfo(early?.latest ?? latest ?? host.getEnterOptionsSync?.() ?? host.getLaunchOptionsSync?.()),
        ...createDiscoveryFeatures(platform, host),
        recorder: recorderBinding?.recorder,
        customerService:
            platform === 'douyin' && supportsDouyinCustomerService(host)
                ? (signal) =>
                      callbackCall(signal, (callbacks) =>
                          host.openCustomerServiceConversation!({ ...callbacks, type: 3 }),
                      )
                : undefined,
        inputText:
            platform === 'douyin' &&
            host.showKeyboard &&
            host.hideKeyboard &&
            host.onKeyboardComplete &&
            host.offKeyboardComplete
                ? (value, maxLength, signal) => {
                      signal.throwIfAborted();
                      if (cancelInput || keyboardClosing) throw new SdkError('SDK_BUSY', '键盘正在使用');
                      return new Promise<string>((resolve, reject) => {
                          let done = false;
                          let detach = () => {};
                          const finish = (hasError: boolean, text?: string, error?: unknown) => {
                              if (done) return;
                              done = true;
                              detach();
                              cancelInput = undefined;
                              try {
                                  host.offKeyboardComplete!(completed);
                              } catch {
                                  keyboardClosing = true;
                                  hasError = true;
                                  error = new SdkError('SDK_CLEANUP_FAILED', '键盘监听清理失败');
                              }
                              if (hasError) reject(error);
                              else if (typeof text !== 'string' || text.length > maxLength) {
                                  reject(new SdkError('SDK_INVALID_RESULT', '键盘返回内容无效'));
                              } else {
                                  resolve(text);
                              }
                          };
                          const completed = (result: { value: string }) => finish(false, result?.value);
                          const cancel = () => {
                              finish(
                                  true,
                                  undefined,
                                  signal.reason ?? new ForgeError('FORGE_SCOPE_DISPOSED', '输入已取消'),
                              );
                              keyboardClosing = true;
                              try {
                                  host.hideKeyboard!({
                                      success: () => {
                                          keyboardClosing = false;
                                      },
                                      fail: () => {},
                                  });
                              } catch {
                                  /* Keep lock until keyboard dismissal confirms */
                              }
                          };
                          cancelInput = cancel;
                          try {
                              host.onKeyboardComplete!(completed);
                              detach = signal.onAbort(cancel);
                              if (done) {
                                  detach();
                                  return;
                              }
                              host.showKeyboard!({
                                  defaultValue: value,
                                  maxLength,
                                  multiple: false,
                                  confirmHold: false,
                                  confirmType: 'done',
                                  success: () => {},
                                  fail: () =>
                                      finish(true, undefined, new SdkError('SDK_PLATFORM_ERROR', '键盘打开失败')),
                              });
                          } catch (error) {
                              finish(true, undefined, error);
                          }
                      });
                  }
                : undefined,
        paymentPlatform: paymentPlatform,
        paymentSupported: () => paymentPlatform() !== undefined,
        checkPaymentSession: host.checkSession
            ? async (signal) => {
                  await callbackCall(signal, (callbacks) => host.checkSession!(callbacks));
              }
            : undefined,
        requestGamePayment:
            (platform === 'douyin' && (host.requestGamePayment || host.openAwemeCustomerService)) ||
            (platform === 'wechat' && host.requestMidasPaymentGameItem)
                ? async (options, signal): Promise<GamePaymentResult> => {
                      signal.throwIfAborted();
                      if (options.mode === 'wechat-goods') {
                          if (
                              platform !== 'wechat' ||
                              !paymentPlatform() ||
                              !/^[0-9a-f]{64}$/.test(options.paySig) ||
                              !/^[0-9a-f]{64}$/.test(options.signature) ||
                              !options.signData
                          )
                              throw new SdkError('SDK_PAYMENT_INVALID', '微信道具订单参数无效');
                          const { signData, paySig, signature } = options;
                          return new Promise<GamePaymentResult>((resolve, reject) => {
                              const finish = (result: GamePaymentResult) => {
                                  activePayments.delete(stop);
                                  resolve(result);
                              };
                              const stop = () => finish({ status: 'unconfirmed' });
                              activePayments.add(stop);
                              try {
                                  host.requestMidasPaymentGameItem!({
                                      signData,
                                      paySig,
                                      signature,
                                      success: () => finish({ status: 'returned' }),
                                      fail: (err) =>
                                          finish({
                                              status: 'unconfirmed',
                                              failure: [-2, 1, 7].includes(err.errCode ?? 0) ? 'cancelled' : 'unknown',
                                              errCode: err.errCode,
                                          }),
                                  });
                              } catch {
                                  activePayments.delete(stop);
                                  reject(new SdkError('SDK_PAYMENT_FAILED', '无法打开微信收银台'));
                              }
                          });
                      }
                      if (platform !== 'douyin') throw new SdkError('SDK_PAYMENT_INVALID', '订单渠道不匹配');
                      const validAndroid =
                          options.mode === 'game' &&
                          options.env === 0 &&
                          options.goodType === 2 &&
                          options.platform === 'android' &&
                          options.currencyType === 'CNY' &&
                          typeof host.requestGamePayment === 'function';
                      const validIos =
                          options.mode === 'douyin-diamond' &&
                          options.goodType === 2 &&
                          options.platform === 'ios' &&
                          options.currencyType === 'DIAMOND' &&
                          typeof host.openAwemeCustomerService === 'function';
                      if (
                          (!validAndroid && !validIos) ||
                          options.platform !== paymentPlatform() ||
                          !Number.isSafeInteger(options.orderAmount) ||
                          options.orderAmount <= 0 ||
                          !options.customId ||
                          !options.goodName ||
                          Array.from(options.goodName).length > 10 ||
                          options.extraInfo.length > 256
                      ) {
                          throw new SdkError('SDK_PAYMENT_INVALID', '服务端支付参数无效');
                      }
                      return new Promise<GamePaymentResult>((resolve, reject) => {
                          let done = false;
                          const finish = (result: GamePaymentResult) => {
                              if (done) return;
                              done = true;
                              activePayments.delete(stopPayment);
                              resolve(result);
                          };
                          const stopPayment = () => finish({ status: 'unconfirmed' });
                          activePayments.add(stopPayment);
                          const callbacks: CallbackOptions<unknown> = {
                              success: () => finish({ status: 'returned' }),
                              fail: (error) => {
                                  const code = error?.errCode ?? error?.errNo;
                                  const failure =
                                      code === -2
                                          ? 'cancelled'
                                          : code === -15099
                                            ? 'limited'
                                            : code === 4
                                              ? 'network'
                                              : 'unknown';
                                  finish({
                                      status: 'unconfirmed',
                                      failure,
                                      ...(Number.isSafeInteger(code) ? { errCode: code } : {}),
                                  });
                              },
                          };
                          try {
                              if (options.mode === 'douyin-diamond') {
                                  host.openAwemeCustomerService!({
                                      goodType: options.goodType,
                                      orderAmount: options.orderAmount,
                                      goodName: options.goodName,
                                      currencyType: options.currencyType,
                                      zoneId: options.zoneId,
                                      customId: options.customId,
                                      extraInfo: options.extraInfo,
                                      ...callbacks,
                                  });
                              } else if (options.mode === 'game') {
                                  host.requestGamePayment!({
                                      ...options,
                                      ...callbacks,
                                  });
                              }
                          } catch {
                              activePayments.delete(stopPayment);
                              reject(new SdkError('SDK_PAYMENT_FAILED', '无法打开收银台，请查询订单状态'));
                          }
                      });
                  }
                : undefined,
        login: host.login
            ? async (signal): Promise<PlatformCredential> => {
                  const value = await callbackCall<{ code?: string; anonymousCode?: string }>(signal, (callbacks) =>
                      host.login!({ ...callbacks, ...(platform === 'douyin' ? { force: true } : {}) }),
                  );
                  if (
                      !(typeof value.code === 'string' && value.code) &&
                      !(typeof value.anonymousCode === 'string' && value.anonymousCode)
                  ) {
                      throw new SdkError('SDK_INVALID_RESULT', '平台未返回有效登录凭证');
                  }
                  return Object.freeze({
                      kind: 'platform',
                      provider: platform,
                      code: value.code,
                      anonymousCode: value.anonymousCode,
                      simulated: false,
                  });
              }
            : undefined,
        rewardedVideo: host.createRewardedVideoAd
            ? (adUnitId, signal, onShown) => {
                  signal.throwIfAborted();
                  if (adCleanupFailed) {
                      throw new SdkError('SDK_AD_CLEANUP_FAILED', '上一个广告未能销毁，请重新启动 SDK');
                  }
                  return createRewardedVideo(
                      () => host.createRewardedVideoAd!({ adUnitId }),
                      signal,
                      activeVideos,
                      () => {
                          adCleanupFailed = true;
                      },
                      onShown,
                  );
              }
            : undefined,
        share: host.shareAppMessage
            ? (options, signal) => {
                  signal.throwIfAborted();
                  host.shareAppMessage!(options);
                  return Promise.resolve({ status: 'invoked', simulated: false });
              }
            : undefined,
        vibrate:
            host.vibrateShort && host.vibrateLong
                ? async (kind, signal) => {
                      await callbackCall(signal, (callbacks) =>
                          kind === 'long'
                              ? host.vibrateLong!(callbacks)
                              : host.vibrateShort!({
                                    ...callbacks,
                                    ...(platform === 'wechat' ? { type: 'medium' as const } : {}),
                                }),
                      );
                  }
                : undefined,
        setClipboard: host.setClipboardData
            ? async (text, signal) => {
                  await callbackCall(signal, (callbacks) => host.setClipboardData!({ ...callbacks, data: text }));
              }
            : undefined,
        getClipboard: host.getClipboardData
            ? async (signal) => {
                  const value = await callbackCall<{ data: string }>(signal, (callbacks) =>
                      host.getClipboardData!(callbacks),
                  );
                  if (typeof value.data !== 'string') throw new SdkError('SDK_INVALID_RESULT', '平台剪贴板结果无效');
                  return value.data;
              }
            : undefined,
    };
    return adapter;
}
