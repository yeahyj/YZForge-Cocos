import type { ClockDriver, OverlayKind } from '../contracts';

import type { RuntimeTelemetry } from './telemetry';

import type { AssetCache } from './asset-cache';
import type { NodeHostAdapter, RuntimeNode } from './node-host';

export const OVERLAY_ORDER: Readonly<Record<OverlayKind, number>> = Object.freeze({
    guide: 10,
    toast: 20,
    loading: 30,
});

export interface UIManagerOptions<TNode extends RuntimeNode> {
    readonly rootNode: TNode;
    readonly host: Pick<
        NodeHostAdapter<TNode>,
        | 'createFullscreenChild'
        | 'destroyNode'
        | 'isDestroyed'
        | 'setActive'
        | 'appendChild'
        | 'removeFromParent'
        | 'setSiblingIndex'
        | 'setInputBlocked'
    >;
    readonly assets: AssetCache;
    readonly clock: ClockDriver;
    readonly telemetry?: RuntimeTelemetry;
    readonly defaultExitTimeoutMs?: number;
    readonly onError?: (error: unknown) => void;
}
