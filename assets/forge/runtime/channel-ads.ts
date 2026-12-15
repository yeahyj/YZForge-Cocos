import { ForgeError } from '../core/errors.ts';
import type { HttpAbortSignal } from './http';
import { type BannerHandle, type InterstitialResult, type RewardedResult, SdkError } from './sdk-contracts.ts';
import type { MiniGameSdkHost } from './minigame-host';

// 小游戏插屏与自适应底部空间的横幅。

/** 小游戏宿主用于横幅定位的窗口数据，坐标与尺寸均使用宿主逻辑像素。 */
export interface AdWindow {
    /** 窗口宽度。 */
    windowWidth: number;
    /** 窗口高度。 */
    windowHeight: number;
    /** 可摆放广告的设备安全矩形。 */
    safeArea?: { left: number; top: number; right: number; bottom: number };
}

/** 小游戏实际创建的横幅广告，适配器用它跟踪尺寸及错误。 */
export interface MiniGameBanner {
    /** 横幅在宿主窗口中的位置和尺寸。 */
    style: { left: number; top: number; width: number; height?: number };
    /** 请求显示广告并等待宿主响应。 */
    show(): Promise<void>;
    /** 隐藏横幅以便后续复用。 */
    hide(): void | Promise<void>;
    /** 释放平台广告实例。 */
    destroy(): void | Promise<void>;
    /** 订阅实际广告尺寸变化。 */
    onResize(callback: (size: { width: number; height: number }) => void): void;
    /** 解除原尺寸回调。 */
    offResize(callback: (size: { width: number; height: number }) => void): void;
    /** 监听该横幅上报的错误。 */
    onError(callback: (error: unknown) => void): void;
    /** 解除原错误回调。 */
    offError(callback: (error: unknown) => void): void;
}

/** 小游戏视频类广告接口，用于加载、展示及判断玩家是否完整观看。 */
export interface MiniGameVideo {
    /** 提前加载广告素材。 */
    load(): Promise<void>;
    /** 请求展示，并等待宿主响应。 */
    show(): Promise<void>;
    /** 监听关闭及可选的完整观看标志和次数。 */
    onClose(callback: (value?: { isEnded?: boolean; count?: number }) => void): void;
    /** 解除指定的关闭回调。 */
    offClose(callback: (value?: { isEnded?: boolean; count?: number }) => void): void;
    /** 监听渠道广告错误。 */
    onError(callback: (error: unknown) => void): void;
    /** 解除指定的错误回调。 */
    offError(callback: (error: unknown) => void): void;
    /** 释放宿主广告实例。 */
    destroy?(): void | Promise<void>;
}

/** 小游戏宿主提供的录屏管理器，录制结果通过事件回调返回。 */
export interface MiniGameRecorder {
    /** 开始录屏，可传入宿主允许的时长选项。 */
    start(options?: { duration?: number }): void;
    /** 请求停止录制。 */
    stop(): void;
    /** 登记宿主确认开始录屏时的回调。 */
    onStart(callback: () => void): void;
    /** 移除对应的开始回调。 */
    offStart?(callback: () => void): void;
    /** 登记停止回调以接收录像路径和时长。 */
    onStop(callback: (value?: { videoPath?: string; duration?: number }) => void): void;
    /** 移除对应的停止回调。 */
    offStop?(callback: (value?: { videoPath?: string; duration?: number }) => void): void;
    /** 登记录屏失败回调。 */
    onError(callback: (error: unknown) => void): void;
    /** 移除对应的错误回调。 */
    offError?(callback: (error: unknown) => void): void;
}

type VideoClose = { isEnded?: boolean; count?: number } | undefined;

/** 插屏和激励视频共用一个平台实例的加载、展示、关闭与异步清理流程。 */
function presentVideo<T>(
    create: () => MiniGameVideo,
    signal: HttpAbortSignal,
    active: Set<() => Promise<void>>,
    cleanupFailed: () => void,
    result: (value: VideoClose) => T,
    onShown?: () => void,
    destroyOnAbort = false,
): Promise<T> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const ad = create();
        let stage: 'loading' | 'presenting' | 'closing' = 'loading';
        const closing = () => stage === 'closing';
        let detach = () => {};
        let cleanup: Promise<void> | undefined;

        const finish = (outcome: { value: T } | { error: unknown }): Promise<void> => {
            if (closing()) return cleanup ?? Promise.resolve();
            stage = 'closing';
            detach();
            cleanup = (async () => {
                let failed = false;
                for (const release of [() => ad.offClose(close), () => ad.offError(fail), () => ad.destroy?.()]) {
                    try {
                        await Promise.resolve(release());
                    } catch {
                        failed = true;
                    }
                }
                active.delete(stop);
                if (failed) {
                    cleanupFailed();
                    throw new SdkError('SDK_AD_CLEANUP_FAILED', '广告实例清理失败');
                }
            })();
            void cleanup.then(() => ('error' in outcome ? reject(outcome.error) : resolve(outcome.value)), reject);
            return cleanup;
        };

        const close = (value?: VideoClose) => {
            // 注册回调或加载时可能回放上一次关闭，只有本次已调用 show 才能结算。
            if (stage !== 'presenting') return;
            try {
                // 宿主可能在回调返回后复用结果对象，清理广告前先确认本次观看结果。
                void finish({ value: result(value) });
            } catch (error) {
                void finish({ error });
            }
        };
        const fail = (error: unknown) => {
            const code = error && typeof error === 'object' ? (error as { errCode?: number }).errCode : undefined;
            void finish({ error: new SdkError('SDK_AD_FAILED', `广告加载或展示失败（${code ?? 'unknown'}）`) });
        };
        const stop = () => finish({ error: new ForgeError('FORGE_SCOPE_DISPOSED', 'SDK 已结束') });
        active.add(stop);

        try {
            ad.onClose(close);
            if (closing()) return;
            ad.onError(fail);
            if (closing()) return;
            detach = signal.onAbort((reason) => {
                if (stage === 'loading' || (destroyOnAbort && ad.destroy)) void finish({ error: reason });
            });
            if (closing()) {
                detach();
                return;
            }
            void ad
                .load()
                .then(() => {
                    if (closing()) return;
                    signal.throwIfAborted();
                    stage = 'presenting';
                    return ad.show().then(() => {
                        if (!closing()) onShown?.();
                    });
                })
                .catch(fail);
        } catch (error) {
            void finish({ error });
        }
    });
}

/** 显示一次插屏，等待用户关闭后回收实例。 */
export function createInterstitial(
    create: () => MiniGameVideo,
    signal: HttpAbortSignal,
    active: Set<() => Promise<void>>,
    cleanupFailed: () => void = () => {},
    onShown?: () => void,
): Promise<InterstitialResult> {
    return presentVideo(create, signal, active, cleanupFailed, () => ({ shown: true }), onShown);
}

/** 等待宿主明确确认观看结果，未确认时不得发奖。 */
export function createRewardedVideo(
    create: () => MiniGameVideo,
    signal: HttpAbortSignal,
    active: Set<() => Promise<void>>,
    cleanupFailed: () => void,
    onShown: () => void,
): Promise<RewardedResult> {
    return presentVideo(
        create,
        signal,
        active,
        cleanupFailed,
        (value) => {
            const count = value?.count === undefined ? 1 : value.count;
            if (value?.isEnded === true && Number.isSafeInteger(count) && count > 0) {
                return Object.freeze({ status: 'completed', completedCount: count, simulated: false });
            }
            const status = value?.isEnded === false ? 'skipped' : 'unknown';
            return Object.freeze({ status, completedCount: 0, simulated: false });
        },
        onShown,
        true,
    );
}

/** 根据底部可用区域、横幅尺寸和窗口安全区计算左上坐标。空间不足或要求隐藏时返回 undefined。 */
export function bannerPosition(
    window: AdWindow,
    width: number,
    height: number,
    freeTop: number | null,
): { left: number; top: number } | undefined {
    if (
        freeTop === null ||
        !Number.isFinite(freeTop) ||
        freeTop < 0 ||
        freeTop > 1 ||
        ![width, height, window.windowWidth, window.windowHeight].every((n) => Number.isFinite(n) && n > 0)
    ) {
        return undefined;
    }
    const safe = window.safeArea ?? { left: 0, top: 0, right: window.windowWidth, bottom: window.windowHeight };
    const left = (window.windowWidth - width) / 2;
    const top = Math.min(window.windowHeight, safe.bottom) - height - 8;
    if (left < safe.left || left + width > safe.right || top < Math.max(safe.top, freeTop * window.windowHeight) + 8) {
        return undefined;
    }
    return { left, top };
}

/** 创建跟随窗口变化的宿主横幅句柄，通过 setBottomSpace 提供底部空间，结束时调用 dispose。 */
export function createBanner(id: string, host: MiniGameSdkHost, now = Date.now): BannerHandle {
    interface BannerInstance {
        ad: MiniGameBanner;
        width: number;
        height: number;
        visible: boolean;
        showing: boolean;
        hidden: boolean;
        resize: (size: { width: number; height: number }) => void;
        fail: (error: unknown) => void;
    }

    let current: BannerInstance | undefined;
    let top: number | null = null;
    let disposed = false;
    let failedUntil = 0;
    let cleanup: Promise<void> | undefined;
    let disposing: Promise<void> | undefined;
    let geometry: AdWindow | undefined;
    let sampledAt = 0;

    const read = (fresh = false) => {
        const time = now();
        if (fresh || !geometry || time - sampledAt >= 500 || time < sampledAt) {
            geometry = host.getWindowInfo?.() ?? host.getSystemInfoSync!();
            sampledAt = time;
        }
        return geometry;
    };

    const release = (instance: BannerInstance) => {
        if (current !== instance) return;
        current = undefined;
        const pending = Promise.allSettled([
            Promise.resolve().then(() => instance.ad.offResize(instance.resize)),
            Promise.resolve().then(() => instance.ad.offError(instance.fail)),
            Promise.resolve().then(() => {
                if (!instance.hidden && (instance.visible || instance.showing)) return instance.ad.hide();
            }),
            Promise.resolve().then(() => instance.ad.destroy()),
        ]).then((results) => {
            if (results.some((r) => r.status === 'rejected')) failedUntil = Infinity;
            if (cleanup === pending) cleanup = undefined;
        });
        cleanup = pending;
    };

    const fail = (instance: BannerInstance, _error: unknown) => {
        if (current !== instance) return;
        failedUntil = now() + 60000;
        release(instance);
    };

    const hide = (instance: BannerInstance) => {
        if (current !== instance || instance.hidden || (!instance.visible && !instance.showing)) return;
        instance.visible = false;
        instance.hidden = true;
        try {
            void Promise.resolve(instance.ad.hide()).catch(instance.fail);
        } catch (error) {
            instance.fail(error);
        }
    };

    const update = () => {
        if (disposed || cleanup || now() < failedUntil) return;
        if (top === null) {
            if (current) hide(current);
            return;
        }
        const win = read();
        if (!current) {
            const requestedWidth = win.windowWidth > win.windowHeight ? 128 : 300;
            if (!bannerPosition(win, requestedWidth, 1, top)) return;
            const ad = host.createBannerAd!({
                adUnitId: id,
                style: { left: 0, top: win.windowHeight, width: requestedWidth },
            });
            const instance: BannerInstance = {
                ad,
                width: 0,
                height: 0,
                visible: false,
                showing: false,
                hidden: false,
                resize: (size) => {
                    if (current !== instance) return;
                    geometry = undefined;
                    instance.width = size.width;
                    instance.height = size.height;
                    try {
                        update();
                    } catch (error) {
                        instance.fail(error);
                    }
                },
                fail: (error) => fail(instance, error),
            };
            current = instance;
            ad.onError(instance.fail);
            if (current === instance) ad.onResize(instance.resize);
            return;
        }
        const instance = current;
        const position = bannerPosition(win, instance.width, instance.height, top);
        if (!position) {
            hide(instance);
            return;
        }
        if (instance.ad.style.left !== position.left) instance.ad.style.left = position.left;
        if (instance.ad.style.top !== position.top) instance.ad.style.top = position.top;
        if (instance.visible || instance.showing) return;
        instance.showing = true;
        instance.hidden = false;
        void Promise.resolve()
            .then(async () => {
                if (
                    disposed ||
                    current !== instance ||
                    !bannerPosition(read(true), instance.width, instance.height, top)
                ) {
                    return;
                }
                instance.hidden = false;
                await instance.ad.show();
                if (current !== instance) return;
                const wanted = !disposed && bannerPosition(read(true), instance.width, instance.height, top);
                // 等待确认时已被隐藏的广告，旧确认不能替代新一轮展示。
                if (instance.hidden && wanted) return;
                instance.visible = true;
                instance.hidden = false;
                if (!wanted) hide(instance);
            })
            .catch(instance.fail)
            .finally(() => {
                instance.showing = false;
                if (current === instance && instance.hidden && top !== null) refresh();
            });
    };

    const refresh = () => {
        try {
            update();
        } catch (error) {
            if (current) current.fail(error);
            else failedUntil = now() + 60000;
        }
    };

    const resized = () => {
        geometry = undefined;
        refresh();
    };
    if (host.onWindowResize && host.offWindowResize) host.onWindowResize(resized);
    if (host.onDeviceOrientationChange && host.offDeviceOrientationChange) host.onDeviceOrientationChange(resized);

    return {
        setBottomSpace(value) {
            if (value !== top) geometry = undefined;
            top = value;
            refresh();
        },
        dispose() {
            if (disposed) return disposing;
            disposed = true;
            top = null;
            const listeners = Promise.allSettled([
                Promise.resolve().then(() => {
                    if (host.onWindowResize) return host.offWindowResize?.(resized);
                }),
                Promise.resolve().then(() => {
                    if (host.onDeviceOrientationChange) return host.offDeviceOrientationChange?.(resized);
                }),
            ]);
            if (current) release(current);
            disposing = Promise.all([listeners, cleanup]).then(([results]) => {
                if (failedUntil === Infinity || results.some((r) => r.status === 'rejected')) {
                    throw new SdkError('SDK_AD_CLEANUP_FAILED', '横幅清理失败');
                }
            });
            return disposing;
        },
    };
}
