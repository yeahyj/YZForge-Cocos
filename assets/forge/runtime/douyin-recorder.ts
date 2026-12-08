import { ForgeError } from '../core/errors';
import { callbackCall, type MiniGameSdkHost } from './minigame-host';
import { type RecorderSnapshot, type RecorderStopResult, SdkError, type SdkRecorder } from './sdk-contracts';
import type { MiniGameRecorder } from './channel-ads';

/** 将抖音录屏管理器适配为有状态的录制与分享操作。 */
export function createDouyinRecorder(
    host: MiniGameSdkHost,
    shareMeta: () => { title: string; topic: string },
): { recorder: SdkRecorder; stop(): void } | undefined {
    if (typeof host.getGameRecorderManager !== 'function' || typeof host.shareAppMessage !== 'function') {
        return undefined;
    }
    let manager: MiniGameRecorder | undefined;
    let state: RecorderSnapshot['state'] = 'idle';
    let startedAtMs = 0;
    let videoPath: string | undefined;
    let durationMs = 0;
    let disposed = false;
    let pendingStart: { resolve(): void; reject(error: unknown): void } | undefined;
    let pendingStop: { resolve(result: RecorderStopResult): void; reject(error: unknown): void } | undefined;

    const onStart = () => {
        if (disposed) return;
        state = 'recording';
        startedAtMs = Date.now();
        videoPath = undefined;
        durationMs = 0;
        const start = pendingStart;
        pendingStart = undefined;
        start?.resolve();
    };

    const onStop = (res?: { videoPath?: string; duration?: number }) => {
        if (disposed) return;
        const elapsed = startedAtMs > 0 ? Math.max(0, Date.now() - startedAtMs) : 0;
        const reportedMs =
            typeof res?.duration === 'number' && Number.isFinite(res.duration) && res.duration > 0
                ? Math.round(res.duration * 1000)
                : elapsed;
        state = 'idle';
        startedAtMs = 0;
        const path = typeof res?.videoPath === 'string' ? res.videoPath.trim() : '';
        const valid = path.length > 0 && reportedMs >= 3100;
        videoPath = valid ? path : undefined;
        durationMs = valid ? reportedMs : 0;
        const stopWaiter = pendingStop;
        pendingStop = undefined;
        if (stopWaiter) {
            if (!path && reportedMs >= 3100) {
                stopWaiter.reject(new SdkError('SDK_INVALID_RESULT', '录屏未返回有效视频路径'));
            } else if (valid) {
                stopWaiter.resolve(Object.freeze({ status: 'ready', videoPath: path, durationMs }));
            } else {
                stopWaiter.resolve(Object.freeze({ status: 'too_short', durationMs: reportedMs }));
            }
        }
    };

    const onError = (err: unknown) => {
        if (disposed) return;
        state = 'idle';
        startedAtMs = 0;
        const error = new SdkError(
            'SDK_PLATFORM_ERROR',
            typeof err === 'string' && err ? `录屏失败（${err}）` : '录屏失败',
        );
        const start = pendingStart;
        const stopWaiter = pendingStop;
        pendingStart = undefined;
        pendingStop = undefined;
        start?.reject(error);
        stopWaiter?.reject(error);
    };

    const getManager = (): MiniGameRecorder => {
        if (!manager) {
            manager = host.getGameRecorderManager!();
            manager.onStart(onStart);
            manager.onStop(onStop);
            manager.onError(onError);
        }
        return manager;
    };

    return {
        recorder: {
            snapshot: () =>
                Object.freeze({
                    state,
                    startedAtMs,
                    ...(videoPath ? { videoPath } : {}),
                    durationMs:
                        state === 'recording' && startedAtMs > 0 ? Math.max(0, Date.now() - startedAtMs) : durationMs,
                }),
            start: (signal) => {
                signal.throwIfAborted();
                if (state !== 'idle' || pendingStart || pendingStop) {
                    throw new SdkError('SDK_BUSY', '录屏正在进行中');
                }
                return new Promise<void>((resolve, reject) => {
                    state = 'starting';
                    let detach = () => {};
                    pendingStart = {
                        resolve: () => {
                            detach();
                            resolve();
                        },
                        reject: (error) => {
                            detach();
                            reject(error);
                        },
                    };
                    detach = signal.onAbort((reason) => {
                        if (!pendingStart) return;
                        pendingStart = undefined;
                        state = 'idle';
                        reject(reason);
                    });
                    try {
                        getManager().start({ duration: 300 });
                    } catch (error) {
                        pendingStart = undefined;
                        state = 'idle';
                        detach();
                        reject(error);
                    }
                });
            },
            stop: (signal) => {
                signal.throwIfAborted();
                if (state !== 'recording' || pendingStop) {
                    throw new SdkError('SDK_INVALID_STATE', '当前未在录屏');
                }
                return new Promise<RecorderStopResult>((resolve, reject) => {
                    state = 'stopping';
                    let detach = () => {};
                    pendingStop = {
                        resolve: (value) => {
                            detach();
                            resolve(value);
                        },
                        reject: (error) => {
                            detach();
                            reject(error);
                        },
                    };
                    detach = signal.onAbort((reason) => {
                        if (!pendingStop) return;
                        pendingStop = undefined;
                        reject(reason);
                    });
                    try {
                        getManager().stop();
                    } catch (error) {
                        pendingStop = undefined;
                        state = 'idle';
                        detach();
                        reject(error);
                    }
                });
            },
            shareVideo: (path, signal) =>
                callbackCall<unknown>(signal, (callbacks) => {
                    const { title, topic } = shareMeta();
                    host.shareAppMessage!({
                        ...callbacks,
                        channel: 'video',
                        title,
                        videoTopics: topic ? [topic] : [],
                        hashtag_list: topic ? [topic] : [],
                        extra: {
                            videoPath: path,
                            video_title: title,
                            videoTopics: topic ? [topic] : [],
                            hashtag_list: topic ? [topic] : [],
                        },
                    });
                }).then(() => {
                    if (videoPath === path) {
                        videoPath = undefined;
                        durationMs = 0;
                    }
                }),
        },
        stop: () => {
            disposed = true;
            if (manager) {
                if (state === 'starting' || state === 'recording') {
                    try {
                        manager.stop();
                    } catch {
                        /* Ignore host recorder stop exceptions during teardown */
                    }
                }
                manager.offStart?.(onStart);
                manager.offStop?.(onStop);
                manager.offError?.(onError);
            }
            const cancelled = new ForgeError('FORGE_SCOPE_DISPOSED', 'SDK 已结束');
            pendingStart?.reject(cancelled);
            pendingStop?.reject(cancelled);
            pendingStart = undefined;
            pendingStop = undefined;
            state = 'idle';
        },
    };
}
