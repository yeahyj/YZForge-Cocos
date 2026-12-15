import {
    type AudioBackendDriver,
    type AudioBackendStartInput,
    type BackendVoiceHandle,
    defaultResolveClipSrc,
    disposeAudioResources,
    type MiniGameAudioBackendOptions,
    type MiniGameInnerAudioContext,
} from './audio-backend.ts';

/** 创建使用小游戏 InnerAudioContext 的音频后端，可为特殊资产提供地址解析函数。 */
export function createMiniGameAudioBackend(options: MiniGameAudioBackendOptions): AudioBackendDriver {
    const maxPool = Math.max(1, options.maxSfxPoolSize ?? 12);
    const resolveSrc = options.resolveClipSrc ?? defaultResolveClipSrc;
    options.host.setInnerAudioOption?.({ mixWithOther: false, obeyMuteSwitch: false });

    // 背景音乐独占上下文。无法解除监听的宿主在停止后直接销毁，避免旧回调随复用不断累积。
    let bgmCtx: MiniGameInnerAudioContext | null = null;
    let stopBgm: (() => void) | null = null;
    const idleSfxPool: MiniGameInnerAudioContext[] = [];
    let disposed = false;

    const ensureBgmContext = (): MiniGameInnerAudioContext => {
        if (!bgmCtx) {
            const ctx = options.host.createInnerAudioContext();
            try {
                ctx.obeyMuteSwitch = false;
                bgmCtx = ctx;
            } catch (error) {
                ctx.destroy();
                throw error;
            }
        }
        return bgmCtx;
    };

    const releaseSfxContext = (ctx: MiniGameInnerAudioContext) => {
        if (disposed || !ctx.offEnded || (ctx.onError && !ctx.offError) || idleSfxPool.length >= maxPool) {
            ctx.destroy();
            return;
        }
        idleSfxPool.push(ctx);
    };

    return {
        kind: 'minigame',

        startBgm(input: AudioBackendStartInput): BackendVoiceHandle {
            stopBgm?.();

            const ctx = ensureBgmContext();
            let logicallyPlaying = !input.startPaused;
            let stoppedByEngine = false;

            let failed = false;
            const onError = () => {
                failed = true;
                if (!stoppedByEngine) input.onEnded();
            };
            const control = (operation: 'play' | 'pause', rewind = false) => {
                try {
                    if (rewind) ctx.seek?.(0);
                    // seek 可能同步派发错误并销毁上下文。
                    if (!failed && !stoppedByEngine) ctx[operation]();
                } catch (error) {
                    onError();
                    throw error;
                }
            };
            const handleEnded = () => {
                if (stoppedByEngine) return;
                if (!input.loop) input.onEnded();
                // 进入后台或展示广告前排队的结束事件可能晚于暂停抵达。
                else if (logicallyPlaying) control('play', true);
            };
            const handleUnexpectedStop = () => {
                if (!stoppedByEngine && input.loop && logicallyPlaying) control('play');
            };
            const stop = () => {
                if (stoppedByEngine) return;
                stoppedByEngine = true;
                stopBgm = null;
                let reusable = false;
                try {
                    ctx.offEnded?.(handleEnded);
                    ctx.offStop?.(handleUnexpectedStop);
                    ctx.offError?.(onError);
                    if (failed || !ctx.offEnded || (ctx.onStop && !ctx.offStop) || (ctx.onError && !ctx.offError))
                        return;
                    ctx.stop();
                    reusable = true;
                } finally {
                    // 只有完整解绑并停止的上下文可以继续使用。
                    if (!reusable) {
                        bgmCtx = null;
                        ctx.destroy();
                    }
                }
            };
            stopBgm = stop;
            try {
                ctx.onEnded(handleEnded);
                ctx.onStop?.(handleUnexpectedStop);
                ctx.onError?.(onError);
                ctx.loop = input.loop;
                ctx.volume = input.effectiveVolume;
                ctx.src = resolveSrc(input.key, input.clipAsset);
                if (!failed && !input.startPaused) ctx.play();
            } catch (error) {
                failed = true;
                stop();
                throw error;
            }

            return {
                setVolume(vol: number) {
                    if (!stoppedByEngine) {
                        ctx.volume = vol;
                    }
                },
                pause() {
                    if (stoppedByEngine || !logicallyPlaying) return;
                    logicallyPlaying = false;
                    control('pause');
                },
                resume() {
                    if (stoppedByEngine || logicallyPlaying) return;
                    logicallyPlaying = true;
                    control('play');
                },
                stop,
            };
        },

        startSfx(input: AudioBackendStartInput): BackendVoiceHandle | null {
            if (disposed) return null;
            const ctx = idleSfxPool.pop() ?? options.host.createInnerAudioContext();
            let finished = false;

            const cleanupAndRecycle = (notifyEnded: boolean, failed = false) => {
                if (finished) return;
                finished = true;
                try {
                    try {
                        ctx.offEnded?.(onEnded);
                        ctx.offError?.(onError);
                    } catch (error) {
                        ctx.destroy();
                        throw error;
                    }
                    if (failed) ctx.destroy();
                    else releaseSfxContext(ctx);
                } finally {
                    if (notifyEnded) input.onEnded();
                }
            };

            const onEnded = () => cleanupAndRecycle(true);
            const onError = () => cleanupAndRecycle(true, true);
            const control = (operation: 'play' | 'pause') => {
                if (finished) return;
                try {
                    ctx[operation]();
                } catch (error) {
                    onError();
                    throw error;
                }
            };

            try {
                ctx.obeyMuteSwitch = false;
                ctx.onEnded(onEnded);
                ctx.onError?.(onError);
                ctx.loop = false;
                ctx.volume = input.effectiveVolume;
                ctx.src = resolveSrc(input.key, input.clipAsset);
                if (!finished) ctx.seek?.(0);
                if (!finished && !input.startPaused) ctx.play();
            } catch (error) {
                cleanupAndRecycle(false, true);
                throw error;
            }

            return {
                setVolume(vol: number) {
                    if (!finished) ctx.volume = vol;
                },
                pause() {
                    control('pause');
                },
                resume() {
                    control('play');
                },
                stop() {
                    if (finished) return;
                    try {
                        ctx.stop();
                    } catch (error) {
                        cleanupAndRecycle(false, true);
                        throw error;
                    }
                    cleanupAndRecycle(false);
                },
            };
        },

        trimIdlePool(): number {
            const count = idleSfxPool.length;
            while (idleSfxPool.length > 0) {
                idleSfxPool.pop()!.destroy();
            }
            return count;
        },

        getPooledContextCount(): number {
            return idleSfxPool.length + (bgmCtx ? 1 : 0);
        },

        dispose(): void {
            if (disposed) return;
            disposed = true;
            disposeAudioResources([
                () => stopBgm?.(),
                () => {
                    const music = bgmCtx;
                    bgmCtx = null;
                    music?.destroy();
                },
                ...idleSfxPool.splice(0).map((ctx) => () => ctx.destroy()),
            ]);
        },
    };
}
