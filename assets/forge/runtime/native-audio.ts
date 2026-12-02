import type { AudioBackendDriver, AudioBackendStartInput, BackendVoiceHandle } from './audio-backend';

/* ============================================================================
 * 2. APK / iOS Native Voice Pool Backend
 *    - Pre-allocated / pooled native voice channels (`maxVoices`)
 *    - Priority-aware SFX voice stealing (never steals dedicated BGM slot!)
 * ========================================================================== */

export interface NativeVoiceChannel {
    play(clipAsset: unknown, loop: boolean, volume: number, onEnded: () => void): void;
    setVolume(volume: number): void;
    pause(): void;
    resume(): void;
    stop(): void;
    destroy?(): void;
}

export interface NativeAudioBackendOptions {
    readonly createChannel: (role: 'bgm' | 'sfx', index: number) => NativeVoiceChannel;
    readonly maxSfxVoices?: number;
    readonly warmupVoices?: number;
}

interface ActiveNativeSfxSlot {
    readonly channel: NativeVoiceChannel;
    priority: number;
    startedSeq: number;
    evict: () => void;
}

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
