import type { ClockDriver, ReadonlySignal, ScopeContract, SecondTickerContract } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';
import { batch, signal } from './signals';
export { CalendarClock } from './calendar-clock';
export { type FixedStepClockOptions, FixedStepClock } from './simulation-clock';

/**
 * Forge Next Four-Track Clock Foundation:
 * 1. SystemClockDriver + foregroundDeadline / createStopwatch (Monotonic Foreground Track)
 * 2. CalendarClock (Server-Anchored UTC + Reactive Cross-Day Signal Track)
 * 3. FixedStepClock (Gameplay Timescale / Hitstop / Deterministic Fixed-Step Track)
 * 4. SecondTicker (Shared Whole-Second Managed UI Countdown Broadcaster Track)
 */

/* ============================================================================
 * Track 1: Monotonic Foreground Clock Driver & Deadlines
 * ========================================================================== */

export class SystemClockDriver implements ClockDriver {
    private hidden = false;
    private generation = 0;
    private readonly listeners: Array<() => void> = [];
    private readonly readMonotonic: () => number;
    private readonly readDeviceNow: () => number;

    constructor(
        readonly continuesInBackground = false,
        readMonotonic?: () => number,
        readDeviceNow: () => number = Date.now,
    ) {
        this.readDeviceNow = readDeviceNow;
        if (readMonotonic) {
            this.readMonotonic = readMonotonic;
        } else {
            if (
                typeof performance === 'undefined' ||
                typeof performance.now !== 'function' ||
                performance.now === Date.now
            ) {
                throw new ForgeError(
                    'FORGE_MONOTONIC_CLOCK_UNAVAILABLE',
                    'Supply a real monotonic ClockDriver; Date.now is not a monotonic clock',
                );
            }
            this.readMonotonic = performance.now.bind(performance);
        }
        forgeInvariant(
            Number.isFinite(this.readMonotonic()),
            'FORGE_MONOTONIC_CLOCK_INVALID',
            'Monotonic clock source must return finite milliseconds',
        );
    }

    get epoch(): number {
        return this.generation;
    }

    get background(): boolean {
        return this.hidden;
    }

    deviceNowMs(): number {
        return this.readDeviceNow();
    }

    monotonicMs(): number {
        return this.readMonotonic();
    }

    wake(callback: () => void, afterMs: number): () => void {
        const clamped = Math.min(60000, Math.max(0, afterMs));
        const timer = setTimeout(callback, clamped);
        return () => clearTimeout(timer);
    }

    setBackground(hidden: boolean): void {
        if (hidden === this.hidden) return;
        this.hidden = hidden;
        if (!hidden && !this.continuesInBackground) {
            this.generation++;
        }
        const snapshot = this.listeners.slice();
        for (let i = 0; i < snapshot.length; i++) {
            snapshot[i]();
        }
    }

    onStateChange(callback: () => void): () => void {
        this.listeners.push(callback);
        return () => {
            const idx = this.listeners.indexOf(callback);
            if (idx >= 0) this.listeners.splice(idx, 1);
        };
    }
}

/**
 * Schedules a callback after `durationMs` of active foreground monotonic time.
 * Automatically pauses while `clock.background === true` and resets baseline across `epoch` jumps.
 */
export function foregroundDeadline(
    clock: ClockDriver,
    durationMs: number,
    callback: () => void,
    scope?: ScopeContract,
): () => void {
    forgeInvariant(
        Number.isFinite(durationMs) && durationMs >= 0,
        'FORGE_INVALID_DURATION',
        'durationMs >= 0 required',
    );
    if (scope?.disposed) return () => {};

    let remaining = durationMs;
    let lastMono = clock.monotonicMs();
    let wasHidden = clock.background;
    let lastEpoch = clock.epoch;
    let cancelled = false;
    let stopWake = () => {};
    let stopState = () => {};
    let unregisterScope = () => {};

    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        stopWake();
        stopState();
        unregisterScope();
    };

    const tick = () => {
        if (cancelled) return;
        stopWake();
        const now = clock.monotonicMs();
        if (!wasHidden && lastEpoch === clock.epoch) {
            remaining -= Math.max(0, now - lastMono);
        }
        lastMono = now;
        wasHidden = clock.background;
        lastEpoch = clock.epoch;
        if (remaining <= 0) {
            cancel();
            callback();
        } else if (!clock.background) {
            stopWake = clock.wake(tick, remaining);
        }
    };

    if (scope) {
        unregisterScope = scope.onDispose(cancel);
    }
    stopState = clock.onStateChange(tick);
    tick();
    return cancel;
}

/**
 * Creates a foreground-only monotonic stopwatch bound to `scope`.
 */
export function createStopwatch(clock: ClockDriver, scope: ScopeContract): () => number {
    let elapsed = 0;
    let lastMono = clock.monotonicMs();
    let lastEpoch = clock.epoch;
    let wasBackground = clock.background;
    let stopped = false;

    const read = (): number => {
        if (stopped) return elapsed;
        const now = clock.monotonicMs();
        if (!wasBackground && lastEpoch === clock.epoch && Number.isFinite(now)) {
            elapsed += Math.max(0, now - lastMono);
        }
        lastMono = now;
        lastEpoch = clock.epoch;
        wasBackground = clock.background;
        return elapsed;
    };

    const offState = clock.onStateChange(read);
    scope.onDispose(() => {
        read();
        stopped = true;
        offState();
    });
    return read;
}

/* ============================================================================
 * Track 4: Shared Whole-Second Managed UI Timer Broadcaster
 * ========================================================================== */

export class SecondTicker implements SecondTickerContract {
    private readonly secondSig;
    private readonly subscribers: Array<{
        scope: ScopeContract;
        callback: (nowMs: number, wholeSecond: number) => void;
    }> = [];
    private stopWake: (() => void) | null = null;
    private readonly stopState: () => void;
    private disposed = false;

    constructor(
        private readonly clock: ClockDriver,
        private readonly readNowMs: () => number = () => clock.deviceNowMs(),
    ) {
        this.secondSig = signal<number>(Math.floor(this.readNowMs() / 1000));
        this.stopState = clock.onStateChange(() => {
            if (this.disposed) return;
            if (this.clock.background) {
                this.clearWake();
            } else if (this.subscribers.length > 0) {
                this.broadcastAndRearm();
            }
        });
    }

    get second(): ReadonlySignal<number> {
        return this.secondSig;
    }

    get subscriberCount(): number {
        return this.subscribers.length;
    }

    subscribe(callback: (nowMs: number, wholeSecond: number) => void, scope: ScopeContract): () => void {
        forgeInvariant(!this.disposed, 'FORGE_TICKER_DISPOSED', 'SecondTicker is disposed');
        forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot subscribe SecondTicker on disposed Scope');
        const entry = { scope, callback };
        const wasEmpty = this.subscribers.length === 0;
        this.subscribers.push(entry);

        if (wasEmpty && !this.clock.background) {
            const now = this.readNowMs();
            this.secondSig.set(Math.floor(now / 1000));
            this.armNextWholeSecond(now);
        }

        const detach = () => {
            const idx = this.subscribers.indexOf(entry);
            if (idx >= 0) {
                this.subscribers.splice(idx, 1);
            }
            if (this.subscribers.length === 0) {
                this.clearWake();
            }
        };
        const unregister = scope.onDispose(detach);
        return () => {
            unregister();
            detach();
        };
    }

    private clearWake(): void {
        if (this.stopWake !== null) {
            const stop = this.stopWake;
            this.stopWake = null;
            stop();
        }
    }

    private armNextWholeSecond(nowMs: number): void {
        this.clearWake();
        if (this.disposed || this.clock.background || this.subscribers.length === 0) return;
        const remainder = ((nowMs % 1000) + 1000) % 1000;
        const waitMs = remainder === 0 ? 1000 : 1000 - remainder;
        this.stopWake = this.clock.wake(() => {
            this.broadcastAndRearm();
        }, waitMs);
    }

    private broadcastAndRearm(): void {
        this.clearWake();
        if (this.disposed || this.clock.background || this.subscribers.length === 0) return;
        const nowMs = this.readNowMs();
        const wholeSecond = Math.floor(nowMs / 1000);
        batch(() => {
            this.secondSig.set(wholeSecond);
            const snapshot = this.subscribers.slice();
            for (let i = 0; i < snapshot.length; i++) {
                const sub = snapshot[i];
                if (!sub.scope.disposed) {
                    sub.callback(nowMs, wholeSecond);
                }
            }
        });
        this.armNextWholeSecond(this.readNowMs());
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clearWake();
        this.stopState();
        this.subscribers.length = 0;
    }
}
