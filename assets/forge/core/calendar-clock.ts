import type {
    CalendarClockContract,
    CalendarRules,
    ClockDriver,
    ReadonlySignal,
    ScopeContract,
    ServerClockSample,
} from '../contracts';
import { dayIndex, dayKey as computeDayKey, nextBoundary, normalizeCalendarRules, validEpoch } from './calendar';
import { forgeInvariant } from './errors';
import { signal } from './signals';

/* ============================================================================
 * Track 2: Server-Anchored Calendar Clock & Reactive Cross-Day Signal
 * ========================================================================== */

interface CalendarAnchor {
    readonly utcMs: number;
    readonly monoMs: number;
    readonly epoch: number;
    readonly deviceMs: number;
    readonly fromServer: boolean;
}

export class CalendarClock implements CalendarClockContract {
    readonly rules: Required<CalendarRules>;
    private anchor: CalendarAnchor | null = null;
    private lastEstimateMs: number;
    private observedDayIdx: number;
    private readonly notifiedDayKeys = new Set<string>();
    private readonly dayKeySig;
    private readonly dayListeners: Array<{
        scope: ScopeContract;
        listener: (newDayKey: string, observedAtMs: number) => void;
    }> = [];
    private stopWake = () => {};
    private stopState: () => void;
    private disposed = false;

    constructor(
        private readonly clock: ClockDriver,
        rules: CalendarRules = {},
    ) {
        this.rules = normalizeCalendarRules(rules);
        const initialNow = validEpoch(Math.floor(clock.deviceNowMs()));
        this.lastEstimateMs = initialNow;
        this.observedDayIdx = dayIndex(initialNow, this.rules);
        const initialKey = computeDayKey(initialNow, this.rules);
        this.notifiedDayKeys.add(initialKey);
        this.dayKeySig = signal<string>(initialKey);
        this.stopState = clock.onStateChange(() => {
            if (this.disposed) return;
            if (!this.clock.background) {
                this.refreshBoundary();
            } else {
                if (this.anchor) {
                    const utcMs = this.nowMs();
                    this.anchor = {
                        ...this.anchor,
                        utcMs,
                        deviceMs: this.clock.deviceNowMs(),
                        monoMs: this.clock.monotonicMs(),
                    };
                }
                this.stopWake();
            }
        });
        this.scheduleNextBoundaryWake(initialNow);
    }

    get dayKey(): ReadonlySignal<string> {
        return this.dayKeySig;
    }

    get anchored(): boolean {
        return this.anchor?.fromServer === true && this.anchor.epoch === this.clock.epoch;
    }

    nowMs(): number {
        if (this.anchor === null) {
            return validEpoch(Math.floor(this.clock.deviceNowMs()));
        }
        const monoMs = this.clock.monotonicMs();
        if (this.anchor.epoch !== this.clock.epoch) {
            // The monotonic clock may restart on resume. Carry the server offset over elapsed device time.
            const deviceMs = this.clock.deviceNowMs();
            const utcMs = Math.max(this.lastEstimateMs, this.anchor.utcMs + deviceMs - this.anchor.deviceMs);
            this.anchor = { utcMs, deviceMs, monoMs, epoch: this.clock.epoch, fromServer: false };
        }
        const delta = Math.max(0, monoMs - this.anchor.monoMs);
        this.lastEstimateMs = validEpoch(Math.floor(this.anchor.utcMs + delta));
        return this.lastEstimateMs;
    }

    syncAnchor(sample: ServerClockSample): void {
        forgeInvariant(
            Number.isFinite(sample.rttMs) && sample.rttMs >= 0 && sample.rttMs <= 30000,
            'FORGE_INVALID_TIME_SAMPLE',
            'RTT must be within [0, 30000] ms',
        );
        const estimatedUtc = validEpoch(Math.floor(sample.serverUtcMs + sample.rttMs / 2));
        this.anchor = {
            utcMs: estimatedUtc,
            monoMs: this.clock.monotonicMs(),
            epoch: this.clock.epoch,
            deviceMs: this.clock.deviceNowMs(),
            fromServer: true,
        };
        this.lastEstimateMs = estimatedUtc;
        this.refreshBoundary();
    }

    refreshBoundary(): string {
        if (this.disposed) return this.dayKeySig.peek();
        const now = this.nowMs();
        const currentIdx = dayIndex(now, this.rules);
        const nextKey = computeDayKey(now, this.rules);
        const notify = currentIdx > this.observedDayIdx && !this.notifiedDayKeys.has(nextKey);
        this.observedDayIdx = currentIdx;
        this.notifiedDayKeys.add(nextKey);
        this.scheduleNextBoundaryWake(now);
        this.dayKeySig.set(nextKey);
        if (notify) {
            const snapshot = this.dayListeners.slice();
            for (let i = 0; i < snapshot.length; i++) {
                const entry = snapshot[i];
                if (!entry.scope.disposed) {
                    entry.listener(nextKey, now);
                }
            }
        }
        return this.dayKeySig.peek();
    }

    onDayChange(listener: (newDayKey: string, observedAtMs: number) => void, scope: ScopeContract): () => void {
        forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot subscribe onDayChange with disposed Scope');
        const entry = { scope, listener };
        this.dayListeners.push(entry);
        const detach = () => {
            const idx = this.dayListeners.indexOf(entry);
            if (idx >= 0) this.dayListeners.splice(idx, 1);
        };
        const unregister = scope.onDispose(detach);
        return () => {
            unregister();
            detach();
        };
    }

    private scheduleNextBoundaryWake(now: number): void {
        this.stopWake();
        if (this.disposed || this.clock.background) return;
        const boundaryMs = nextBoundary(now, 'day', this.rules);
        const waitMs = Math.max(1, boundaryMs - now);
        this.stopWake = this.clock.wake(() => {
            this.refreshBoundary();
        }, waitMs);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.stopWake();
        this.stopState();
        this.dayListeners.length = 0;
    }
}
