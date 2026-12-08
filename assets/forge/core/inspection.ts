import type { UILayer, OverlayKind, ViewLifecycleTimestamps } from '../contracts';

export type TimingPhase = 'code' | 'prepare' | 'resources' | 'mount' | 'interactive' | 'release';
export interface RuntimeTiming {
    readonly kind: 'ui.open' | 'ui.release' | 'asset.acquire' | 'asset.release';
    readonly key: string;
    readonly outcome: 'ok' | 'failed' | 'cancelled';
    readonly cache: 'cold' | 'warm' | 'pooled' | 'joined' | null;
    readonly startedAtMs: number;
    readonly durationMs: number;
    readonly phases: readonly { readonly phase: TimingPhase; readonly elapsedMs: number }[];
}
interface TimingInspection {
    readonly timings?: readonly RuntimeTiming[];
}
export interface AssetCacheStats extends TimingInspection {
    readonly residentCount: number;
    readonly activeLeaseCount: number;
    readonly inFlightCount: number;
    readonly lruCount: number;
    readonly lruBytes: number;
    readonly maxLruBytes: number;
    readonly peakBytes: number;
    readonly syncHits: number;
    readonly syncMisses: number;
    readonly deduplicatedLoads: number;
    readonly evictions: number;
    readonly reloadsAfterEviction: number;
}

export interface UIStackEntrySnapshot {
    readonly instanceId: number;
    readonly viewId: string;
    readonly layer: UILayer;
    readonly overlayKind?: OverlayKind;
    readonly state: 'preparing' | 'entering' | 'active' | 'suspended' | 'closing';
    readonly inputLocked: boolean;
    readonly modal: boolean;
    readonly timestamps: ViewLifecycleTimestamps;
}

export interface UIStackSnapshot extends TimingInspection {
    readonly scene: UIStackEntrySnapshot | null;
    readonly pendingScene: UIStackEntrySnapshot | null;
    readonly pages: readonly UIStackEntrySnapshot[];
    readonly popups: readonly UIStackEntrySnapshot[];
    readonly overlays: readonly UIStackEntrySnapshot[];
    readonly queuedPopups: number;
    readonly pooledViews: readonly string[];
}
