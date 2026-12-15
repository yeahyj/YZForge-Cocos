import { ForgeError } from '../core/errors.ts';
import { Scope } from '../core/scope.ts';
import { callbackCall, type MiniGameSdkHost } from './minigame-host.ts';
import { type RecorderSnapshot, type RecorderStopResult, SdkError, type SdkRecorder } from './sdk-contracts.ts';
import type { MiniGameRecorder } from './channel-ads';

// 同一宿主可能跨 SDK 会话复用录屏管理器，其事件不带请求 ID。
const attached = new WeakSet<MiniGameRecorder>();
const recordingSeconds = 300;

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
    let cancelledStart: 'starting' | 'stopping' | undefined;
    let drain: Scope | undefined;
    let pendingStart: { resolve(): void; reject(error: unknown): void } | undefined;
    let pendingStop: { resolve(result: RecorderStopResult): void; reject(error: unknown): void } | undefined;

    const detachManager = () => {
        const current = manager;
        if (!current) return;
        manager = undefined;
        let failed = false;
        for (const off of [
            () => current.offStart?.(onStart),
            () => current.offStop?.(onStop),
            () => current.offError?.(onError),
        ]) {
            try {
                off();
            } catch {
                failed = true;
            }
        }
        attached.delete(current);
        if (failed) throw new SdkError('SDK_CLEANUP_FAILED', '录屏回调清理失败');
    };

    const finishCancellation = () => {
        cancelledStart = undefined;
        drain?.dispose();
        drain = undefined;
    };

    // 启动尚未确认时，宿主可能忽略或拒绝 stop。等真实的启动回调到达后再补停一次。
    const interruptStart = () => {
        cancelledStart = 'starting';
        state = 'stopping';
        // 宿主可能永远不回调。补停监听最多保留一次录制的时长，不能永久占用共享管理器。
        drain = new Scope('recorder-cancel');
        const timeout = setTimeout(() => {
            finishCancellation();
            state = 'idle';
            try {
                manager?.stop();
            } catch (error) {
                console.error('[Forge] Recorder cancellation timed out', error);
            } finally {
                if (disposed) detachManager();
            }
        }, recordingSeconds * 1000);
        drain.onDispose(() => clearTimeout(timeout));
        try {
            manager?.stop();
        } catch {
            // 由 onStart 补停，或由 onStop / onError 确认启动已结束。
        }
    };

    const onStart = () => {
        if (cancelledStart === 'starting') {
            cancelledStart = 'stopping';
            try {
                manager?.stop();
            } catch (error) {
                // 有些宿主仍在分发启动回调，此时无法同步停止。离开回调栈后再试。
                void Promise.resolve().then(() => {
                    if (cancelledStart !== 'stopping') return;
                    try {
                        manager?.stop();
                    } catch (retryError) {
                        finishCancellation();
                        state = 'recording';
                        console.error('[Forge] Recorder did not stop after cancellation', error, retryError);
                        if (disposed) detachManager();
                    }
                });
            }
            return;
        }
        if (disposed || !pendingStart) return;
        state = 'recording';
        startedAtMs = Date.now();
        videoPath = undefined;
        durationMs = 0;
        const start = pendingStart;
        pendingStart = undefined;
        start?.resolve();
    };

    const onStop = (res?: { videoPath?: string; duration?: number }) => {
        if (cancelledStart) {
            finishCancellation();
            state = 'idle';
            if (disposed) detachManager();
            return;
        }
        if (disposed || state === 'idle') return;
        if (pendingStart) {
            pendingStart.reject(new SdkError('SDK_PLATFORM_ERROR', '录屏在启动前结束'));
            pendingStart = undefined;
        }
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
        finishCancellation();
        state = 'idle';
        if (disposed) return detachManager();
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
            const current = host.getGameRecorderManager!();
            if (attached.has(current)) throw new SdkError('SDK_BUSY', '录屏管理器仍被其他会话占用');
            manager = current;
            attached.add(current);
            try {
                current.onStart(onStart);
                current.onStop(onStop);
                current.onError(onError);
            } catch (error) {
                detachManager();
                throw error;
            }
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
                if (disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', 'SDK 已结束');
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
                        reject(reason);
                        interruptStart();
                    });
                    try {
                        getManager().start({ duration: recordingSeconds });
                    } catch (error) {
                        if (!pendingStart) return;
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
                        if (!pendingStop) return;
                        pendingStop = undefined;
                        state = 'recording';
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
            if (disposed) return;
            disposed = true;
            const cancelled = new ForgeError('FORGE_SCOPE_DISPOSED', 'SDK 已结束');
            pendingStart?.reject(cancelled);
            pendingStop?.reject(cancelled);
            pendingStart = undefined;
            pendingStop = undefined;
            if (state === 'starting') interruptStart();
            // 未确认的启动仍由这三个宿主回调收尾，不能提前丢失补停机会。
            if (cancelledStart) return;
            try {
                if (state === 'recording' || state === 'stopping') manager?.stop();
            } finally {
                state = 'idle';
                detachManager();
            }
        },
    };
}
