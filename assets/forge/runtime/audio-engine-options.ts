import type { AssetTypeMap, AssetCacheContract, AssetKey, AssetLease, ClockDriver, ScopeContract } from '../contracts';
import type { AudioBackendDriver, BackendVoiceHandle } from './audio-backend';

/* ============================================================================
 * 3. Unified Synchronous AudioEngine
 * ========================================================================== */

export interface AudioEngineOptions {
    readonly backend: AudioBackendDriver;
    readonly assets: AssetCacheContract;
    readonly clock: ClockDriver;
    readonly defaultMergeWindowMs?: number;
    readonly defaultMaxConcurrencyPerKey?: number;
    readonly defaultMaxColdDelayMs?: number;
}

export interface ActiveSfxInstance {
    readonly keyId: string;
    readonly channel: 'sfx' | 'voice';
    baseVolume: number;
    readonly startedAtMs: number;
    readonly handle: BackendVoiceHandle;
    readonly lease: AssetLease<AssetTypeMap['AudioClip']> | null;
    readonly detachOwner: () => void;
    stop: () => void;
}

export interface ActiveBgmState {
    readonly seq: number;
    readonly key: AssetKey<'AudioClip'>;
    readonly baseVolume: number;
    readonly loop: boolean;
    handle: BackendVoiceHandle | null;
    loadScope?: ScopeContract;
    lease: AssetLease<AssetTypeMap['AudioClip']> | null;
    detachOwner: () => void;
}
