import {
    type AudioBackendDriver,
    type AudioBackendStartInput,
    type BackendVoiceHandle,
    defaultResolveClipSrc,
    type MiniGameAudioBackendOptions,
    type MiniGameInnerAudioContext,
} from './audio-backend';

/** 创建使用小游戏 InnerAudioContext 的音频后端，可为特殊资产提供地址解析函数。 */
export function createMiniGameAudioBackend(options: MiniGameAudioBackendOptions): AudioBackendDriver {
    const maxPool = Math.max(1, options.maxSfxPoolSize ?? 12);
    const resolveSrc = options.resolveClipSrc ?? defaultResolveClipSrc;
    options.host.setInnerAudioOption?.({ mixWithOther: false, obeyMuteSwitch: false });

    // Dedicated BGM context — NEVER shared with SFX pool so mini-game OS never evicts BGM!
    let bgmCtx: MiniGameInnerAudioContext | null = null;
    let detachBgmListeners: (() => void) | null = null;
    const idleSfxPool: MiniGameInnerAudioContext[] = [];
    let disposed = false;

    const ensureBgmContext = (): MiniGameInnerAudioContext => {
        if (!bgmCtx) {
            bgmCtx = options.host.createInnerAudioContext();
            bgmCtx.obeyMuteSwitch = false;
        }
        return bgmCtx;
    };

    const releaseSfxContext = (ctx: MiniGameInnerAudioContext) => {
        if (disposed || idleSfxPool.length >= maxPool) {
            ctx.destroy();
            return;
        }
        idleSfxPool.push(ctx);
    };

    return {
        kind: 'minigame',

        startBgm(input: AudioBackendStartInput): BackendVoiceHandle {
            detachBgmListeners?.();
            detachBgmListeners = null;

            const ctx = ensureBgmContext();
            let logicallyPlaying = !input.startPaused;
            let stoppedByEngine = false;

            const handleEnded = () => {
                if (stoppedByEngine) return;
                if (input.loop && logicallyPlaying) {
                    ctx.seek?.(0);
                    ctx.play();
                    return;
                }
                input.onEnded();
            };

            // Guard against WeChat/Douyin unexpectedly firing `onStop` on looping BGM after system interrupt
            const handleUnexpectedStop = () => {
                if (stoppedByEngine || !input.loop || !logicallyPlaying) return;
                ctx.play();
            };

            ctx.onEnded(handleEnded);
            ctx.onStop?.(handleUnexpectedStop);
            detachBgmListeners = () => {
                ctx.offEnded?.(handleEnded);
                ctx.offStop?.(handleUnexpectedStop);
            };

            ctx.src = resolveSrc(input.key, input.clipAsset);
            ctx.loop = input.loop;
            ctx.volume = input.effectiveVolume;
            if (!input.startPaused) {
                ctx.play();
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
                    ctx.pause();
                },
                resume() {
                    if (stoppedByEngine || logicallyPlaying) return;
                    logicallyPlaying = true;
                    ctx.play();
                },
                stop() {
                    if (stoppedByEngine) return;
                    stoppedByEngine = true;
                    logicallyPlaying = false;
                    detachBgmListeners?.();
                    detachBgmListeners = null;
                    ctx.stop();
                },
            };
        },

        startSfx(input: AudioBackendStartInput): BackendVoiceHandle | null {
            if (disposed) return null;
            const ctx = idleSfxPool.pop() ?? options.host.createInnerAudioContext();
            ctx.obeyMuteSwitch = false;
            let finished = false;

            const cleanupAndRecycle = (notifyEnded: boolean) => {
                if (finished) return;
                finished = true;
                ctx.offEnded?.(onEnded);
                ctx.offError?.(onError);
                releaseSfxContext(ctx);
                if (notifyEnded) {
                    input.onEnded();
                }
            };

            const onEnded = () => cleanupAndRecycle(true);
            const onError = () => cleanupAndRecycle(true);

            ctx.onEnded(onEnded);
            ctx.onError?.(onError);
            ctx.src = resolveSrc(input.key, input.clipAsset);
            ctx.loop = false;
            ctx.volume = input.effectiveVolume;
            ctx.seek?.(0);
            if (!input.startPaused) {
                ctx.play();
            }

            return {
                setVolume(vol: number) {
                    if (!finished) ctx.volume = vol;
                },
                pause() {
                    if (!finished) ctx.pause();
                },
                resume() {
                    if (!finished) ctx.play();
                },
                stop() {
                    if (finished) return;
                    ctx.stop();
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
            detachBgmListeners?.();
            detachBgmListeners = null;
            if (bgmCtx) {
                bgmCtx.stop();
                bgmCtx.destroy();
                bgmCtx = null;
            }
            while (idleSfxPool.length > 0) {
                idleSfxPool.pop()!.destroy();
            }
        },
    };
}
