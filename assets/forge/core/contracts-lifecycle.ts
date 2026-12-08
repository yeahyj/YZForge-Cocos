/**
 * Forge Next — Single Source of Truth Core Interface Contracts.
 *
 * Zero engine dependencies: this file defines the exact compile-time contracts
 * shared across `assets/forge/core`, `assets/forge/runtime`, `tools/forge`, and
 * coarse-grained feature bundles (`assets/code/<bundle>/<slice>`).
 */

/* ============================================================================
 * 0. Compile-Time Async Guard & Common Primitives
 * ========================================================================== */

/** Rejects Promise/PromiseLike return types at compile time to prevent accidental `async` callbacks. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

/** Rejects both direct Promise returns and functions returning Promises (e.g. `effect(() => async () => {})`). */
export type DisallowAsyncEffectReturn<R> = [R] extends [PromiseLike<unknown>]
    ? never
    : R extends (...args: never[]) => infer C
      ? [C] extends [PromiseLike<unknown>]
          ? never
          : R
      : R;

/** Synchronous computation or mutation function; compile-time and runtime checked against `async`. */
export type SyncFn<R = void> = () => NotPromise<R>;

/** Synchronous unary updater; compile-time and runtime checked against `async`. */
export type SyncUpdater<T, R = T> = (value: T) => NotPromise<R>;

/** Standard synchronous disposable handle. */
export interface Disposable {
    dispose(): void;
}

/* ============================================================================
 * 1. Deterministic Synchronous Disposal Tree — Scope
 * ========================================================================== */

export interface ScopeSnapshot {
    readonly id: number;
    readonly label: string;
    readonly disposed: boolean;
    readonly cleanupCount: number;
    readonly inFlightCount: number;
    readonly children: readonly ScopeSnapshot[];
}

/**
 * Pure synchronous deterministic disposal tree.
 *
 * `dispose()` synchronously unbinds listeners, unsubscribes signals, stops animations,
 * and returns pooled nodes & asset leases in LIFO order. In-flight async tasks never
 * block `dispose()`; instead, stale writebacks are blocked via `commit()` and late
 * resource arrivals are immediately released via `guardAsync()`.
 */
export interface ScopeContract extends Disposable {
    readonly id: number;
    readonly label: string;
    readonly disposed: boolean;
    readonly inFlightCount: number;

    /** Creates a child Scope that is automatically disposed when this Scope disposes. */
    child(label: string): ScopeContract;

    /** Registers a synchronous cleanup callback; returns an unregister function. */
    onDispose<R = void>(cleanup: SyncFn<R>): () => void;

    /** Binds a Disposable's lifetime to this Scope and returns the same instance. */
    own<D extends Disposable>(resource: D): D;

    /** Subscribes to an event source and synchronously detaches on `dispose()`. */
    listen<E = void>(subscribe: (handler: (event: E) => void) => () => void, handler: (event: E) => void): () => void;

    /**
     * Executes `mutation` synchronously ONLY if `!this.disposed`.
     * Throws `FORGE_ASYNC_FORBIDDEN` if `mutation` returns a Promise.
     * @returns `true` if executed, `false` if intercepted because Scope is already disposed.
     */
    commit<R = void>(mutation: SyncFn<R>): boolean;

    /**
     * Tracks an in-flight async operation without delaying synchronous `dispose()`.
     * If this Scope is already disposed when `task` resolves, `onLateResolve(value)` is
     * invoked immediately to release any underlying adapter/engine lease, and the returned
     * Promise rejects with `FORGE_SCOPE_DISPOSED`.
     */
    guardAsync<T>(task: Promise<T>, onLateResolve?: (value: T) => void, label?: string): Promise<T>;

    /** Optional barrier for tests and application shutdown to await all in-flight operations settling. */
    whenSettled(): Promise<void>;

    /** Read-only diagnostic snapshot of active cleanups, children, and in-flight operations. */
    inspect(): ScopeSnapshot;
}

/* ============================================================================
 * 2. Fine-Grained Reactive Signals — Signal / Computed / Effect
 * ========================================================================== */

export interface ReadonlySignal<T> {
    /** Reads current value and records dependency if evaluated inside a `computed` or `effect`. */
    (): T;
    /** Reads current value without recording a reactive dependency. */
    peek(): T;
    /** Subscribes to value changes; auto-unsubscribes if `scope` is provided and disposed. */
    subscribe<R = void>(listener: SyncFn<R>, scope?: ScopeContract): () => void;
    /** Monotonically increasing value revision counter. */
    readonly version: number;
}

export interface Signal<T> extends ReadonlySignal<T> {
    /** Assigns a new value (`Object.is` deduplicated unless custom `equals` is configured). */
    set(next: NotPromise<T>): void;
    /** Updates value from previous value using a strictly synchronous updater. */
    update(updater: SyncUpdater<T, T>): void;
}

export interface Computed<T> extends ReadonlySignal<T> {
    readonly isComputed: true;
}

export interface EffectHandle extends Disposable {
    readonly active: boolean;
}

export type EffectCleanup = () => void;

export type EffectCleanupRegistrar = <C = void>(cleanup: SyncFn<C>) => void;

export type EffectFn<R extends void | EffectCleanup = void | EffectCleanup> = (
    onCleanup: EffectCleanupRegistrar,
) => R & DisallowAsyncEffectReturn<R>;

export interface SignalOptions<T> {
    readonly equals?: (a: T, b: T) => boolean;
    readonly label?: string;
}

/* ============================================================================
 * 3. Four-Track Clocks — Monotonic, Calendar, FixedStepClock, SecondTicker
 * ========================================================================== */

export interface ClockDriver {
    deviceNowMs(): number;
    monotonicMs(): number;
    readonly epoch: number;
    readonly background: boolean;
    readonly continuesInBackground: boolean;
    wake(callback: () => void, afterMs: number): () => void;
    onStateChange(callback: () => void): () => void;
}

export type CalendarUnit = 'day' | 'week' | 'month' | 'year';

export interface CalendarRules {
    /** Fixed timezone offset relative to UTC in minutes (`[-840, 840]`; `480` = UTC+8). */
    readonly offsetMinutes?: number;
    /** Week start day (`0` = Sunday .. `6` = Saturday; defaults to `1` Monday). */
    readonly weekStartsOn?: number;
    /** Daily reset minute from local midnight (`[0, 1439]`; e.g., `240` = 04:00). */
    readonly resetMinute?: number;
}

export interface ServerClockSample {
    readonly serverUtcMs: number;
    readonly rttMs: number;
}

export interface CalendarClockContract extends Disposable {
    /** Estimated server-anchored (or device fallback) UTC timestamp in milliseconds. */
    nowMs(): number;
    /** Whether current UTC estimate comes from a valid current-epoch server anchor. */
    readonly anchored: boolean;
    /** Reactive cross-day signal emitting canonical period key (`day:YYYY-MM-DD:...`) on day rollover. */
    readonly dayKey: ReadonlySignal<string>;
    /** Effective calendar rules. */
    readonly rules: Required<CalendarRules>;
    /** Updates server anchor using RTT-validated sample and immediately reconciles `dayKey`. */
    syncAnchor(sample: ServerClockSample): void;
    /** Forces foreground boundary check (automatically wired to `ClockDriver.onStateChange`). */
    refreshBoundary(): string;
    /** Subscribes to cross-day transitions (never re-fires an already-observed older day on rollback). */
    onDayChange(listener: (newDayKey: string, observedAtMs: number) => void, scope: ScopeContract): () => void;
}

export interface SimStepResult {
    /** Number of fixed-step simulation ticks to execute this frame (`0` when paused or in hitstop). */
    readonly steps: number;
    /** Fixed step delta in milliseconds. */
    readonly fixedDeltaMs: number;
    /** Interpolation factor in `[0, 1)` for smooth visual presentation between fixed ticks. */
    readonly alpha: number;
    /** Total simulated gameplay milliseconds elapsed. */
    readonly elapsedSimMs: number;
    /** Total fixed ticks executed so far. */
    readonly tickCount: number;
}

export interface FixedStepClockContract {
    readonly fixedDeltaMs: number;
    readonly timeScale: number;
    readonly paused: boolean;
    readonly hitstopRemainingMs: number;
    readonly elapsedSimMs: number;
    readonly tickCount: number;
    setPaused(paused: boolean): void;
    setTimeScale(scale: number): void;
    /** Triggers a freeze-frame hitstop measured in real unscaled foreground milliseconds. */
    hitstop(durationMs: number): void;
    /** Advances simulation accumulator by `realDeltaMs` and returns deterministic fixed-step plan. */
    step(realDeltaMs: number): SimStepResult;
    reset(): void;
}

export interface SecondTickerContract extends Disposable {
    /** Reactive whole-second counter (`Math.floor(nowMs / 1000)`). */
    readonly second: ReadonlySignal<number>;
    readonly subscriberCount: number;
    /** Subscribes to shared whole-second ticks; auto-sleeps timer when subscriberCount reaches 0 or backgrounded. */
    subscribe(callback: (nowMs: number, wholeSecond: number) => void, scope: ScopeContract): () => void;
}

/* ============================================================================
 * 4. Dual-Layer Storage — PersistStore & ReceiptStore
 * ========================================================================== */

export interface StorageBackend {
    /** Adapters over one physical storage share this identity within the JS runtime. */
    readonly storageIdentity?: object;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface PersistKey<T> {
    readonly id: string;
    readonly version: number;
    readonly defaultValue: () => T;
    readonly validate: (value: unknown) => value is T;
    readonly migrations?: Readonly<Record<number, (value: unknown) => unknown>>;
}

export type PersistReadResult<T> =
    | {
          readonly status: 'loaded' | 'migrated' | 'recovered' | 'defaulted';
          readonly value: T;
          readonly seq: number;
      }
    | {
          readonly status: 'corrupted' | 'incompatible';
      };

export interface PersistFlushFailure {
    readonly keyId: string;
    readonly error: unknown;
}

export interface PersistFlushReport {
    readonly flushedKeys: readonly string[];
    readonly failures: readonly PersistFlushFailure[];
}

/**
 * Layer 1: End-of-frame debounced batch-coalescing preference/cache store with dual-slot backup recovery.
 */
export interface PersistStoreContract extends Disposable {
    /** Dirty keys in this namespace and its descendants. */
    readonly pendingCount: number;
    in(namespace: string): PersistStoreContract;
    read<T>(key: PersistKey<T>): PersistReadResult<T>;
    get<T>(key: PersistKey<T>): T;
    /** Updates memory immediately and schedules a coalesced end-of-frame flush. */
    set<T>(key: PersistKey<T>, value: T): void;
    /** Synchronously writes both slots. Pass false for this namespace only. Reported key paths are relative. */
    flush(includeDescendants?: boolean): PersistFlushReport;
    remove<T>(key: PersistKey<T>): void;
}

export type ReceiptStatus = 'pending' | 'committed' | 'cancelled';

export type ReceiptDecision<TState> =
    { action: 'commit'; nextState: TState } | { action: 'discard' } | { action: 'keep' } | { action: 'cancel' };

export interface ReceiptRecord<TPayload = unknown> {
    readonly orderId: string;
    readonly seq: number;
    readonly channel: string;
    readonly productId: string;
    readonly payload: TPayload;
    readonly status: ReceiptStatus;
    readonly createdAtMs: number;
    readonly committedAtMs?: number;
    readonly checksum: string;
}

export interface PrepareOrderInput<TPayload = unknown> {
    readonly orderId: string;
    readonly channel: string;
    readonly productId: string;
    readonly payload: TPayload;
    readonly nowMs?: number;
}

export interface CommitOrderInput<TState, TPayload = unknown> {
    readonly orderId: string;
    readonly channel: string;
    readonly productId: string;
    readonly payload: TPayload;
    readonly nowMs?: number;
    /** Pure synchronous state transition producing the updated economy/inventory snapshot. */
    readonly applyState: (currentState: TState, receipt: ReceiptRecord<TPayload>) => NotPromise<TState>;
}

export interface ReceiptDeliveryEvidence {
    readonly ledgerId: string;
    readonly orderId: string;
    readonly delivery: 'already-granted' | 'not-granted';
}

export interface ReceiptCommitOutcome<TState, TPayload = unknown> {
    readonly status: 'committed' | 'duplicate';
    readonly seq: number;
    readonly state: TState;
    readonly receipt: ReceiptRecord<TPayload>;
}

/**
 * Layer 2: Sequence-numbered atomic transaction & receipt reconciliation store.
 * Guarantees wallet/inventory state and receipt records commit atomically with idempotent replay.
 */
export interface ReceiptStoreContract<TState> {
    readonly state: ReadonlySignal<TState>;
    readonly lastSeq: number;
    getState(): TState;
    getReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined;
    /** Reactive lookup scoped to changes of one specific order. */
    observeReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined;
    /** Resolve only a colliding legacy archive using independent delivery history for this ledger and order. */
    reconcileLegacyOrder<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
        evidence: ReceiptDeliveryEvidence,
    ): ReceiptCommitOutcome<TState, TPayload>;
    listPending(): readonly ReceiptRecord[];
    /** Persists a `pending` order record before invoking an external/simulated payment channel. */
    prepareOrder<TPayload>(input: PrepareOrderInput<TPayload>): ReceiptRecord<TPayload>;
    /**
     * Atomically commits `applyState(state)` + `committed` receipt through the same checksummed transaction journal.
     * Duplicate callbacks with identical payload return `{ status: 'duplicate' }` without re-running `applyState`.
     * Mismatched payload for an existing `orderId` throws `FORGE_RECEIPT_CONFLICT`.
     */
    commitOrder<TPayload>(input: CommitOrderInput<TState, TPayload>): ReceiptCommitOutcome<TState, TPayload>;
    /** Lets an enclosing transaction persist the original order when its legacy archive is ambiguous. */
    tryCommitOrder<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
    ): ReceiptCommitOutcome<TState, TPayload> | { readonly status: 'pending-recovery' };
    /**
     * Reconciles unconfirmed `pending` orders on startup/re-entry.
     * A commit updates the balance. Cancel durably closes the order, discard removes it,
     * and keep leaves it available for a later status query.
     */
    reconcilePending(
        resolver: (pending: ReceiptRecord, currentState: TState) => NotPromise<ReceiptDecision<TState>>,
        nowMs?: number,
    ): readonly ReceiptRecord[];
}
