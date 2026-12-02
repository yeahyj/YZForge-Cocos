import type { AssetKey } from '../contracts';

/* ============================================================================
 * Audio Backend Abstraction (Mini-Game InnerAudioContext vs APK/iOS Native Pool)
 * ========================================================================== */

export interface BackendVoiceHandle {
    setVolume(effectiveVolume: number): void;
    pause(): void;
    resume(): void;
    stop(): void;
}

export interface AudioBackendStartInput {
    readonly key: AssetKey<'AudioClip'>;
    readonly clipAsset: unknown;
    readonly loop: boolean;
    readonly effectiveVolume: number;
    readonly priority: number;
    readonly startPaused: boolean;
    readonly onEnded: () => void;
}

export interface AudioBackendDriver {
    readonly kind: 'minigame' | 'native';
    startBgm(input: AudioBackendStartInput): BackendVoiceHandle;
    startSfx(input: AudioBackendStartInput): BackendVoiceHandle | null;
    trimIdlePool(): number;
    getPooledContextCount(): number;
    dispose(): void;
}

/* ============================================================================
 * 1. WeChat / Douyin Mini-Game Backend
 *    - Exclusive `InnerAudioContext` for BGM (prevents eviction by SFX bursts +
 *      auto-recovers if platform unexpectedly stops a looping BGM while active)
 *    - Pooled `InnerAudioContext[]` for SFX
 * ========================================================================== */

export interface MiniGameInnerAudioContext {
    src: string;
    loop: boolean;
    volume: number;
    obeyMuteSwitch?: boolean;
    play(): void;
    pause(): void;
    stop(): void;
    seek?(positionSec: number): void;
    destroy(): void;
    onEnded(cb: () => void): void;
    offEnded?(cb: () => void): void;
    onStop?(cb: () => void): void;
    offStop?(cb: () => void): void;
    onError?(cb: (err: unknown) => void): void;
    offError?(cb: (err: unknown) => void): void;
}

export interface MiniGameAudioHost {
    createInnerAudioContext(): MiniGameInnerAudioContext;
    setInnerAudioOption?(opts: { mixWithOther?: boolean; obeyMuteSwitch?: boolean }): void;
}

export interface MiniGameAudioBackendOptions {
    readonly host: MiniGameAudioHost;
    readonly maxSfxPoolSize?: number;
    readonly resolveClipSrc?: (key: AssetKey<'AudioClip'>, clipAsset: unknown) => string;
}

export function defaultResolveClipSrc(key: AssetKey<'AudioClip'>, clipAsset: unknown): string {
    if (typeof clipAsset === 'string' && clipAsset.length > 0) {
        return clipAsset;
    }
    if (clipAsset && typeof clipAsset === 'object') {
        const candidate = clipAsset as { nativeUrl?: string; url?: string; src?: string };
        if (typeof candidate.nativeUrl === 'string' && candidate.nativeUrl.length > 0) {
            return candidate.nativeUrl;
        }
        if (typeof candidate.src === 'string' && candidate.src.length > 0) {
            return candidate.src;
        }
        if (typeof candidate.url === 'string' && candidate.url.length > 0) {
            return candidate.url;
        }
    }
    return `${key.bundle}/${key.path}`;
}
