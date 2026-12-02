import { ForgeError } from '../core/errors';
import type { HttpAbortSignal } from './http';
import { type BannerHandle, type InterstitialResult, SdkError } from './sdk-contracts';
import type { MiniGameSdkHost } from './minigame-host';

/* ============================================================================
 * Mini-Game Ads (Interstitial & Adaptive Bottom-Space Banner)
 * ========================================================================== */

export interface AdWindow {
    windowWidth: number;
    windowHeight: number;
    safeArea?: { left: number; top: number; right: number; bottom: number };
}

export interface MiniGameBanner {
    style: { left: number; top: number; width: number; height?: number };
    show(): Promise<void>;
    hide(): void | Promise<void>;
    destroy(): void | Promise<void>;
    onResize(callback: (size: { width: number; height: number }) => void): void;
    offResize(callback: (size: { width: number; height: number }) => void): void;
    onError(callback: (error: unknown) => void): void;
    offError(callback: (error: unknown) => void): void;
}

export interface MiniGameVideo {
    load(): Promise<void>;
    show(): Promise<void>;
    onClose(callback: (value?: { isEnded?: boolean; count?: number }) => void): void;
    offClose(callback: (value?: { isEnded?: boolean; count?: number }) => void): void;
    onError(callback: (error: unknown) => void): void;
    offError(callback: (error: unknown) => void): void;
    destroy?(): void | Promise<void>;
}

export interface MiniGameRecorder {
    start(options?: { duration?: number }): void;
    stop(): void;
    onStart(callback: () => void): void;
    offStart?(callback: () => void): void;
    onStop(callback: (value?: { videoPath?: string; duration?: number }) => void): void;
    offStop?(callback: (value?: { videoPath?: string; duration?: number }) => void): void;
    onError(callback: (error: unknown) => void): void;
    offError?(callback: (error: unknown) => void): void;
}

export function createInterstitial(
    create: () => MiniGameVideo,
    signal: HttpAbortSignal,
    active: Set<() => Promise<void>>,
    cleanupFailed: () => void = () => {},
): Promise<InterstitialResult> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const ad = create();
        let done = false;
        let presenting = false;
        let shown = false;
        let detach = () => {};
        let cleanup: Promise<void> | undefined;

        const finish = (hasError: boolean, error?: unknown): Promise<void> => {
            if (done) return cleanup ?? Promise.resolve();
            done = true;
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
                    throw new SdkError('SDK_AD_CLEANUP_FAILED', '插屏清理失败');
                }
            })();
            void cleanup.then(() => (hasError ? reject(error) : resolve({ shown })), reject);
            return cleanup;
        };

        const close = () => {
            shown = true;
            void finish(false);
        };
        const fail = (error: unknown) => {
            const code = error && typeof error === 'object' ? (error as { errCode?: number }).errCode : undefined;
            void finish(true, new SdkError('SDK_AD_FAILED', `插屏加载或展示失败（${code ?? 'unknown'}）`));
        };
        const stop = () => finish(true, new ForgeError('FORGE_SCOPE_DISPOSED', 'SDK 已结束'));
        active.add(stop);

        try {
            ad.onClose(close);
            ad.onError(fail);
            detach = signal.onAbort((reason) => {
                if (!presenting) void finish(true, reason);
            });
            if (done) {
                detach();
                return;
            }
            void ad
                .load()
                .then(() => {
                    if (done) return;
                    signal.throwIfAborted();
                    presenting = true;
                    return ad.show().then(() => {
                        shown = true;
                    });
                })
                .catch(fail);
        } catch (error) {
            void finish(true, error);
        }
    });
}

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
                if (instance.visible || instance.showing) return instance.ad.hide();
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
                await instance.ad.show();
                if (current !== instance) return;
                instance.visible = true;
                instance.hidden = false;
                if (disposed || !bannerPosition(read(true), instance.width, instance.height, top)) hide(instance);
            })
            .catch(instance.fail)
            .finally(() => {
                instance.showing = false;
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
            if (disposed) return cleanup;
            disposed = true;
            top = null;
            if (host.onWindowResize) host.offWindowResize?.(resized);
            if (host.onDeviceOrientationChange) host.offDeviceOrientationChange?.(resized);
            if (current) release(current);
            return cleanup;
        },
    };
}
