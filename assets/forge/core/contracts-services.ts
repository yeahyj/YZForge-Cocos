import type { AssetKey, AssetKind, UILayer, ViewKey } from './contracts-assets-ui';
import type { Disposable, NotPromise, ReadonlySignal, ScopeContract, SyncFn } from './contracts-lifecycle';

/* ============================================================================
 * 8. Helper Key Factories (Pure Value-Free Contract Helpers)
 * ========================================================================== */

export function defineViewKey<P = void, R = void, L extends UILayer = UILayer>(id: string, layer: L): ViewKey<P, R, L> {
    return Object.freeze({ id, layer });
}

export function defineAssetKey<T = unknown>(
    id: string,
    bundle: string,
    path: string,
    type: AssetKind,
    estimatedBytes?: number,
): AssetKey<T> {
    return Object.freeze(
        estimatedBytes !== undefined ? { id, bundle, path, type, estimatedBytes } : { id, bundle, path, type },
    );
}

export function defineRedDotKey(id: string): RedDotKey {
    return Object.freeze({ id });
}

/* ============================================================================
 * 9. Dual-End Multi-Backend Synchronous Audio Engine
 * ========================================================================== */

export type AudioChannelKind = 'bgm' | 'sfx' | 'voice';

export interface AudioSfxOptions {
    readonly volume?: number;
    readonly channel?: 'sfx' | 'voice';
    /** Anti-stacking merge window in ms for identical `AssetKey.id`; defaults to `35`. */
    readonly mergeWindowMs?: number;
    /** Maximum concurrent voices allowed for this `AssetKey.id`; defaults to `3`. */
    readonly maxConcurrency?: number;
    /** Voice priority for channel stealing (`0` = normal, higher = harder to steal). */
    readonly priority?: number;
    /** Maximum acceptable cold-load delay in ms before silently dropping stale SFX; defaults to `180`. */
    readonly maxColdDelayMs?: number;
    readonly owner?: ScopeContract;
}

export interface AudioBgmOptions {
    readonly volume?: number;
    readonly loop?: boolean;
    readonly owner?: ScopeContract;
}

export interface AudioPlaybackTicket {
    readonly status:
        'playing' | 'loading' | 'merged' | 'dropped-concurrency' | 'dropped-suspended' | 'dropped-disposed';
    readonly keyId: string;
    stop(): void;
}

export interface AudioEngineStats {
    readonly backendKind: 'minigame' | 'native';
    readonly bgmKeyId: string | null;
    readonly bgmPlaying: boolean;
    readonly activeSfxCount: number;
    readonly pooledContextCount: number;
    readonly mergedCount: number;
    readonly concurrencyDroppedCount: number;
    readonly suspendedByBackground: boolean;
    readonly suspendedByHold: boolean;
    readonly activeHoldCount: number;
    readonly muted: boolean;
}

export interface AudioEngineContract extends Disposable {
    /** Pure synchronous SFX fire-and-forget trigger (0 Promise / 0 async传染 at call site). */
    sfx(key: AssetKey<'AudioClip'>, options?: AudioSfxOptions): AudioPlaybackTicket;
    /** Pure synchronous BGM switch (generation-guarded against rapid switches & async loads). */
    bgm(key: AssetKey<'AudioClip'>, options?: AudioBgmOptions): AudioPlaybackTicket;
    stopBgm(): void;
    setVolume(channel: 'master' | AudioChannelKind, volume: number): void;
    getVolume(channel: 'master' | AudioChannelKind): number;
    setMuted(muted: boolean): void;
    /** Acquires a temporary suspension hold (e.g. during rewarded video ads); resumes BGM only when all holds & background clear. */
    acquireSuspensionHold(reason: string, owner?: ScopeContract): () => void;
    inspect(): AudioEngineStats;
}

/* ============================================================================
 * 10. Declarative Red-Dot DAG Engine
 * ========================================================================== */

export interface RedDotKey {
    readonly id: string;
}

export type RedDotAggregateMode = 'sum' | 'any' | 'max';

export type RedDotComputeFn = (childCounts: readonly number[]) => NotPromise<number>;

export interface RedDotBindOptions<TNode = unknown> {
    readonly display?: 'dot' | 'count';
    readonly labelNode?: TNode;
    readonly maxDisplayCount?: number;
}

export interface RedDotEngineContract<TNode = unknown> extends Disposable {
    defineLeaf(key: RedDotKey, initialCount?: number, owner?: ScopeContract): Disposable;
    bindSignal(key: RedDotKey, source: ReadonlySignal<number | boolean>, owner?: ScopeContract): Disposable;
    defineGroup(
        key: RedDotKey,
        children: readonly RedDotKey[],
        mode?: RedDotAggregateMode | RedDotComputeFn,
        owner?: ScopeContract,
    ): Disposable;
    setCount(key: RedDotKey, count: number): void;
    getCount(key: RedDotKey): number;
    signalOf(key: RedDotKey): ReadonlySignal<number>;
    bindNode(key: RedDotKey, badgeNode: TNode, owner: ScopeContract, options?: RedDotBindOptions<TNode>): () => void;
}

/* ============================================================================
 * 11. Platform Adaptation Layer (PAL) Shared Contracts
 * ========================================================================== */

export type PlatformChannel = 'wechat' | 'douyin' | 'android-apk' | 'ios-app' | 'web-preview';

export type PrivacyConsentStatus = 'passthrough' | 'pending' | 'granted' | 'declined';

export interface PrivacyGateContract extends Disposable {
    readonly platform: PlatformChannel;
    readonly policyVersion: number;
    readonly status: ReadonlySignal<PrivacyConsentStatus>;
    readonly consented: boolean;
    readonly blockedAttemptCount: number;
    assertConsented(operation: string): void;
    grantConsent(): void;
    declineConsent(): void;
    /** Awaits explicit user consent (auto-resolves immediately on mini-game passthrough). */
    whenConsented(owner?: ScopeContract): Promise<void>;
    /** Synchronously reads sensitive device info ONLY if consented; throws `FORGE_PRIVACY_BLOCKED` before consent! */
    readProtectedDeviceInfo<T>(fieldName: string, reader: SyncFn<T>): T;
}

export type BackRouteAction =
    'blocked-by-overlay' | 'closed-popup' | 'popped-page' | 'exit-confirm' | 'ignored-closing';

export type QualityTier = 'high' | 'medium' | 'low';

export interface QualityProfile {
    readonly tier: QualityTier;
    readonly targetFps: 30 | 60;
    readonly renderScale: number;
    readonly maxParticles: number;
    readonly enablePostProcess: boolean;
    readonly shakeScale: number;
}

export type MemoryPressureLevel = 'moderate' | 'low' | 'critical';

export interface MemoryReliefReport {
    readonly level: MemoryPressureLevel;
    readonly haltedWarmups: boolean;
    readonly trimmedAssetCount: number;
    readonly purgedUiViewCount: number;
    readonly releasedPoolNodes: number;
    readonly releasedBundles: readonly string[];
    readonly qualityDowngradedTo: QualityTier | null;
}
