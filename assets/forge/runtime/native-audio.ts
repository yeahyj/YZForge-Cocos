import type { AudioBackendDriver, AudioBackendStartInput, BackendVoiceHandle } from './audio-backend';

// 原生音效复用固定数量的声部，并按优先级决定抢占。背景音乐持有独立声部。

/** 原生音频后端中的一个独立声部，可包装 Creator AudioSource。 */
export interface NativeVoiceChannel {
    /** 播放素材，传循环标志、最终音量和自然结束回调。 */
    play(clipAsset: unknown, loop: boolean, volume: number, onEnded: () => void): void;
    /** 更新这个声部音量。 */
    setVolume(volume: number): void;
    /** 暂停并保留播放位置。 */
    pause(): void;
    /** 恢复暂停的声部。 */
    resume(): void;
    /** 停止当前素材。 */
    stop(): void;
    /** 销毁底层声部对象。 */
    destroy?(): void;
}

/** 为原生背景音乐和音效池提供声部工厂与容量。 */
export interface NativeAudioBackendOptions {
    /** 按背景音乐或音效角色和索引创建独立播放通道。 */
    readonly createChannel: (role: 'bgm' | 'sfx', index: number) => NativeVoiceChannel;
    /** 同时可用的音效声部上限，默认 16。 */
    readonly maxSfxVoices?: number;
    /** 初始化时预建的音效声部数，默认 4，受上限约束。 */
    readonly warmupVoices?: number;
}

/** 一个原生音效声部的并发竞争状态。 */
interface ActiveNativeSfxSlot {
    /** 分配的实际声部。 */
    readonly channel: NativeVoiceChannel;
    /** 当前播放请求的优先级。 */
    priority: number;
    /** 本次使用开始的顺序号，供并发满时选择声部。 */
    startedSeq: number;
    /** 抢占此声部前结束原播放的回调。 */
    evict: () => void;
}

/** 创建含独立背景音乐通道与可复用音效池的原生音频后端。 */
export function createNativeAudioBackend(options: NativeAudioBackendOptions): AudioBackendDriver {
    const maxSfxVoices = Math.max(1, options.maxSfxVoices ?? 16);
    const warmup = Math.min(maxSfxVoices, Math.max(0, options.warmupVoices ?? 4));

    let bgmChannel: NativeVoiceChannel | null = null;
    const freeChannels: NativeVoiceChannel[] = [];
    const activeSlots = new Set<ActiveNativeSfxSlot>();
    let totalCreatedSfx = 0;
    let seqCounter = 0;
    let disposed = false;

    for (let i = 0; i < warmup; i++) {
        freeChannels.push(options.createChannel('sfx', totalCreatedSfx++));
    }

    return {
        kind: 'native',

        startBgm(input: AudioBackendStartInput): BackendVoiceHandle {
            if (!bgmChannel) {
                bgmChannel = options.createChannel('bgm', 0);
            }
            const channel = bgmChannel;
            let stopped = false;
            let paused = input.startPaused;

            channel.play(input.clipAsset, input.loop, input.effectiveVolume, () => {
                if (!stopped) input.onEnded();
            });
            if (input.startPaused) {
                channel.pause();
            }

            return {
                setVolume(vol: number) {
                    if (!stopped) channel.setVolume(vol);
                },
                pause() {
                    if (!stopped && !paused) {
                        paused = true;
                        channel.pause();
                    }
                },
                resume() {
                    if (!stopped && paused) {
                        paused = false;
                        channel.resume();
                    }
                },
                stop() {
                    if (stopped) return;
                    stopped = true;
                    channel.stop();
                },
            };
        },

        startSfx(input: AudioBackendStartInput): BackendVoiceHandle | null {
            if (disposed) return null;

            let channel = freeChannels.pop() ?? null;
            if (!channel && totalCreatedSfx < maxSfxVoices) {
                channel = options.createChannel('sfx', totalCreatedSfx++);
            }

            // Priority voice stealing when all hardware channels are saturated
            if (!channel) {
                let victim: ActiveNativeSfxSlot | null = null;
                for (const candidate of activeSlots) {
                    if (candidate.priority > input.priority) continue;
                    if (
                        !victim ||
                        candidate.priority < victim.priority ||
                        (candidate.priority === victim.priority && candidate.startedSeq < victim.startedSeq)
                    ) {
                        victim = candidate;
                    }
                }
                if (!victim) {
                    return null;
                }
                victim.evict();
                channel = freeChannels.pop() ?? null;
                if (!channel) return null;
            }

            const acquiredChannel = channel;
            let released = false;

            const releaseSlot = (notifyEnded: boolean) => {
                if (released) return;
                released = true;
                activeSlots.delete(slot);
                if (!disposed) {
                    freeChannels.push(acquiredChannel);
                } else {
                    acquiredChannel.destroy?.();
                }
                if (notifyEnded) {
                    input.onEnded();
                }
            };

            const slot: ActiveNativeSfxSlot = {
                channel: acquiredChannel,
                priority: input.priority,
                startedSeq: ++seqCounter,
                evict: () => {
                    if (released) return;
                    acquiredChannel.stop();
                    releaseSlot(true);
                },
            };
            activeSlots.add(slot);

            acquiredChannel.play(input.clipAsset, false, input.effectiveVolume, () => releaseSlot(true));
            if (input.startPaused) {
                acquiredChannel.pause();
            }

            return {
                setVolume(vol: number) {
                    if (!released) acquiredChannel.setVolume(vol);
                },
                pause() {
                    if (!released) acquiredChannel.pause();
                },
                resume() {
                    if (!released) acquiredChannel.resume();
                },
                stop() {
                    if (released) return;
                    acquiredChannel.stop();
                    releaseSlot(false);
                },
            };
        },

        trimIdlePool(): number {
            let trimmed = 0;
            while (freeChannels.length > warmup) {
                const ch = freeChannels.pop()!;
                ch.destroy?.();
                totalCreatedSfx = Math.max(0, totalCreatedSfx - 1);
                trimmed++;
            }
            return trimmed;
        },

        getPooledContextCount(): number {
            return freeChannels.length + activeSlots.size + (bgmChannel ? 1 : 0);
        },

        dispose(): void {
            if (disposed) return;
            disposed = true;
            if (bgmChannel) {
                bgmChannel.stop();
                bgmChannel.destroy?.();
                bgmChannel = null;
            }
            for (const slot of Array.from(activeSlots)) {
                slot.channel.stop();
                slot.channel.destroy?.();
            }
            activeSlots.clear();
            while (freeChannels.length > 0) {
                freeChannels.pop()!.destroy?.();
            }
        },
    };
}
