import type { AssetCacheStats, UIStackSnapshot } from './inspection';
import type { Disposable, NotPromise, ReadonlySignal, ScopeContract } from './contracts-lifecycle';

/* ============================================================================
 * 5. Dual-Speed Asset Cache & Leases — AssetCache
 * ========================================================================== */

export type AssetKind =
    | 'Prefab'
    | 'SpriteFrame'
    | 'SpriteAtlas'
    | 'Texture2D'
    | 'ImageAsset'
    | 'JsonAsset'
    | 'AudioClip'
    | 'SkeletonData'
    | 'Material'
    | 'Font';

/**
 * Lightweight serializable asset key safe to export from shared contract files
 * without importing engine classes or concrete feature bundles.
 */
export interface AssetTypeMap {
    readonly [kind: string]: unknown;
}

export interface AssetKey<K extends AssetKind = AssetKind> {
    readonly id: string;
    readonly bundle: string;
    readonly path: string;
    readonly type: K;
    /** Optional estimated memory footprint in bytes (CPU + GPU texture). */
    readonly estimatedBytes?: number;
}

export interface AssetLease<T = unknown> {
    readonly key: AssetKey;
    readonly asset: T;
    readonly released: boolean;
    release(): void;
}

export interface AssetCacheContract extends Disposable {
    /**
     * Fast path: 0-microtask synchronous lookup for resident or warm LRU assets.
     * Returns `undefined` on miss without triggering I/O.
     */
    getSync<K extends AssetKind>(key: AssetKey<K>): AssetTypeMap[K] | undefined;
    acquireSync<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): AssetLease<AssetTypeMap[K]> | undefined;

    /**
     * Slow path: Deduplicated async load bound to `owner`.
     * Holds an internal adapter lease while engine I/O is in flight; if `owner` disposes
     * before completion, safely parks/releases the asset upon physical completion and rejects
     * with `FORGE_SCOPE_DISPOSED`.
     */
    acquire<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): Promise<AssetLease<AssetTypeMap[K]>>;

    /** Acquires multiple required first-screen assets in parallel under `owner`. */
    preload(keys: readonly AssetKey[], owner: ScopeContract): Promise<void>;

    /** Evicts idle zero-reference LRU assets down to `targetBytes` (defaults to configured `maxBytes`). */
    trimLru(targetBytes?: number): number;

    /** Low-memory handler: halts warmups and purges all zero-reference idle assets. */
    onLowMemory(): void;

    /** Waits for all in-flight physical engine loads to settle (used by tests & shutdown). */
    whenIdle(): Promise<void>;

    inspect(): AssetCacheStats;
}

/* ============================================================================
 * 6. Four-Layer Stack UIManager — Scene / Page / Popup / Overlay
 * ========================================================================== */

export type UILayer = 'scene' | 'page' | 'popup' | 'overlay';

export type OverlayKind = 'guide' | 'toast' | 'loading';

export type ViewCachePolicy = 'none' | 'keepOne';

/**
 * Lightweight phantom-typed view identifier.
 * Callers import only `ViewKey<P, R, L>` so bundlers never pull target feature code into main chunks.
 */
export interface ViewKey<P = void, R = void, L extends UILayer = UILayer> {
    readonly id: string;
    readonly layer: L;
    readonly __params?: (params: P) => void;
    readonly __result?: () => R;
}

/** Three-state discriminated union returned by `UIManager.open` and `UIManager.enqueuePopup`. */
export type OpenResult<R> =
    | { readonly status: 'completed'; readonly value: R }
    | { readonly status: 'cancelled' }
    | { readonly status: 'failed'; readonly error: unknown };

export interface OpenOptions {
    /** Optional caller Scope; if disposed while open/queued, cancels and closes the view. */
    readonly owner?: ScopeContract;
}

export interface PopupQueueOptions extends OpenOptions {
    /** Higher numbers pop first; equal priority preserves FIFO order. Defaults to `0`. */
    readonly priority?: number;
}

export type OpenArgs<P> = [P] extends [void] ? [params?: P, options?: OpenOptions] : [params: P, options?: OpenOptions];

export interface ViewLifecycleTimestamps {
    readonly requestedAtMs: number;
    readonly preparedAtMs?: number;
    readonly mountedAtMs?: number;
    readonly interactiveAtMs?: number;
    readonly closingAtMs?: number;
    readonly disposedAtMs?: number;
}

export interface ViewSessionHandle<P, R> {
    readonly instanceId: number;
    readonly params: P;
    /** Active business interaction Scope — disposed immediately in Phase 1 of closing! */
    readonly scope: ScopeContract;
    /** Visual transition/resource Scope — stays alive through Phase 1 exit transition, disposed in Phase 2! */
    readonly visualScope: ScopeContract;
    readonly isInputLocked: () => boolean;
    /** Completes the view with business value `result` and initiates two-phase close. */
    finish: (...args: [R] extends [void] ? [result?: R] : [result: R]) => Promise<void>;
    /** Cancels/dismisses the view (`status: 'cancelled'`) and initiates two-phase close. */
    cancel: () => Promise<void>;
}

export interface ManagedViewInstance<P = unknown, R = unknown, TNode = unknown, Data = unknown> {
    readonly node: TNode;
    onMount(session: ViewSessionHandle<P, R>, data: Data): void;
    onSuspend?(): void;
    onResume?(): void;
    playEnterTransition?(transitionScope: ScopeContract): Promise<void> | void;
    playExitTransition?(transitionScope: ScopeContract): Promise<void> | void;
    onResetForPool?(): void;
}

export interface ViewDescriptor<
    P = unknown,
    R = unknown,
    L extends UILayer = UILayer,
    TNode = unknown,
    Data = unknown,
> {
    readonly key: ViewKey<P, R, L>;
    readonly prepare?: (owner: ScopeContract, params: P) => Data | Promise<Data>;
    readonly prefab?: AssetKey<'Prefab'>;
    readonly preloadAssets?: readonly AssetKey[];
    readonly cachePolicy?: ViewCachePolicy;
    readonly modal?: boolean;
    readonly overlayKind?: OverlayKind;
    readonly exitTimeoutMs?: number;
    readonly createView: (
        prefabAsset: unknown | undefined,
        visualScope: ScopeContract,
    ) => ManagedViewInstance<P, R, TNode, Data>;
}

export interface UIManagerContract<TNode = unknown> extends Disposable {
    readonly stack: ReadonlySignal<UIStackSnapshot>;

    /** Registers a lazy coarse code-bundle loader invoked automatically before opening matching view IDs. */
    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable;

    /** Registers a view implementation (typically invoked when a coarse feature code bundle loads). */
    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable;

    /**
     * Opens a view in its declared layer (`scene`, `page`, `popup`, `overlay`) and resolves
     * with the explicit three-state `OpenResult<R>` (`completed` | `cancelled` | `failed`).
     */
    open<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<OpenResult<R>>;

    /**
     * One-line ergonomic sugar over `open()`:
     * resolves to `R` when `status === 'completed'`, or `undefined` when `cancelled` or `failed`.
     */
    modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined>;

    /**
     * Enqueues a popup into the sequential face-slap ("拍脸") queue ordered by `priority` (desc) then FIFO.
     * Automatically opens the next queued popup as soon as the active popup stack finishes closing.
     */
    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>>;

    /** Handles system/Escape back action or closes top active view in `popup` / `page` stack. */
    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean>;

    /** Closes a specific active view by `ViewKey` (`status: 'cancelled'`). */
    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean>;

    /** Evicts cached `keepOne` view instances and releases their held prefab/node resources. */
    purgeIdlePool(): number;

    inspect(): UIStackSnapshot;
}

/* ============================================================================
 * 7. Dual-Mode Resident-Slot VirtualList
 * ========================================================================== */

export type VirtualItemKey = string | number;

export type VirtualTemplateSource<TNode = unknown> =
    | {
          readonly mode: 'embedded-template';
          /** Child node name inside `Content` (defaults to first inactive child or `'item_template'`). */
          readonly templateNodeName?: string;
          readonly templateNode?: TNode;
      }
    | {
          readonly mode: 'part-prefab';
          readonly prefab: AssetKey<'Prefab'>;
      };

export interface VirtualListLayoutConfig<T> {
    readonly direction?: 'vertical' | 'horizontal';
    /** Items per row for vertical scrolling, or per column for horizontal scrolling. */
    readonly columns?: number;
    /** Physical width and height, independent of scroll direction. */
    readonly itemWidth: number;
    readonly itemHeight: number | ((item: T, index: number) => number);
    readonly spacingX?: number;
    readonly spacingY?: number;
    readonly paddingTop?: number;
    readonly paddingBottom?: number;
    readonly paddingLeft?: number;
    readonly paddingRight?: number;
    /** Extra buffer rows before and after visible viewport; defaults to `1`. */
    readonly overscanRows?: number;
}

export interface VirtualSlotContext<T, TNode = unknown> {
    readonly slotIndex: number;
    readonly node: TNode;
    /** Monotonic generation incremented on every rebind — guards async icon/resource callbacks! */
    readonly generation: number;
    /** Per-binding Scope synchronously disposed immediately before the slot rebinds or parks! */
    readonly scope: ScopeContract;
    readonly index: number;
    readonly key: VirtualItemKey;
    readonly data: T;
}

export interface VirtualListOptions<T, TNode = unknown, TCellState = void> {
    readonly owner: ScopeContract;
    readonly assets?: AssetCacheContract;
    readonly source: VirtualTemplateSource<TNode>;
    readonly keyOf: (item: T, index: number) => VirtualItemKey;
    readonly layout: VirtualListLayoutConfig<T>;
    /** Initial slot pool capacity to pre-allocate; defaults to visible capacity + overscan. */
    readonly warmupSlots?: number;
    /** Frame creation cap during async warmup (`0` or `Infinity` = immediate); defaults to `8`. */
    readonly maxCreatePerFrame?: number;
    /** One-time cell initialization per physical resident slot node. */
    readonly initSlot?: (node: TNode, slotIndex: number) => TCellState;
    /** Synchronous data bind invoked on initial mount, rebind, or single-row `updateItem`. */
    readonly bindSlot: (ctx: VirtualSlotContext<T, TNode>, state: TCellState) => NotPromise<void>;
}

export interface VirtualListSnapshot {
    readonly totalCount: number;
    readonly visibleStartIndex: number;
    readonly visibleEndIndex: number;
    readonly residentSlotCount: number;
    readonly activeSlotCount: number;
    readonly parkedSlotCount: number;
    readonly scrollOffset: number;
    readonly contentExtent: number;
    readonly bindCount: number;
    readonly templateMode: 'embedded-template' | 'part-prefab';
}

export interface VirtualListHandle<T> extends Disposable {
    readonly count: number;
    setItems(items: readonly T[], resetScroll?: boolean): void;
    updateItem(index: number, item: T): void;
    scrollToOffset(offset: number): void;
    scrollToIndex(index: number, align?: 'start' | 'center' | 'end'): void;
    setViewportSize(mainAxisSize: number, crossAxisSize?: number): void;
    refresh(): void;
    whenReady(): Promise<void>;
    inspect(): VirtualListSnapshot;
}

export interface VirtualListContract<TNode = unknown> {
    mount<T, TCellState = void>(options: VirtualListOptions<T, TNode, TCellState>): VirtualListHandle<T>;
}
