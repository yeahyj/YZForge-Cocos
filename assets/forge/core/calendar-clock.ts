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

interface ServerAnchor {
    readonly utcMs: number;
    readonly monoMs: number;
    readonly epoch: number;
    readonly errorMs: number;
}

export class CalendarClock implements CalendarClockContract {
    readonly rules: Required<CalendarRules>;
    private anchor: ServerAnchor | null = null;
    private lastEstimateMs: number;
    private maxObservedDayIdx: number;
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
        this.maxObservedDayIdx = dayIndex(initialNow, this.rules);
        const initialKey = computeDayKey(initialNow, this.rules);
        this.notifiedDayKeys.add(initialKey);
        this.dayKeySig = signal<string>(initialKey);
        this.stopState = clock.onStateChange(() => {
            if (this.disposed) return;
            if (!this.clock.background) {
                this.refreshBoundary();
            } else {
                this.stopWake();
            }
        });
        this.scheduleNextBoundaryWake();
    }

    get dayKey(): ReadonlySignal<string> {
        return this.dayKeySig;
    }

    get anchored(): boolean {
        return this.anchor !== null && this.anchor.epoch === this.clock.epoch;
    }

    nowMs(): number {
        if (this.anchor === null) {
            return validEpoch(Math.floor(this.clock.deviceNowMs()));
        }
        if (this.anchor.epoch !== this.clock.epoch) {
            return this.lastEstimateMs;
        }
        const delta = Math.max(0, this.clock.monotonicMs() - this.anchor.monoMs);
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
            errorMs: sample.rttMs / 2 + 1,
        };
        this.lastEstimateMs = estimatedUtc;
        // Update current dayKey to authoritative server time WITHOUT lowering maxObservedDayIdx
        // or clearing notifiedDayKeys, so rolling back and crossing forward again NEVER fires twice!
        const serverIdx = dayIndex(estimatedUtc, this.rules);
        if (serverIdx < this.maxObservedDayIdx) {
            const serverKey = computeDayKey(estimatedUtc, this.rules);
            this.notifiedDayKeys.add(serverKey);
            this.dayKeySig.set(serverKey);
            this.scheduleNextBoundaryWake();
            return;
        }
        this.refreshBoundary();
    }

    refreshBoundary(): string {
        if (this.disposed) return this.dayKeySig.peek();
        const now = this.nowMs();
        const currentIdx = dayIndex(now, this.rules);
        const nextKey = computeDayKey(now, this.rules);
        this.dayKeySig.set(nextKey);
        if (currentIdx > this.maxObservedDayIdx && !this.notifiedDayKeys.has(nextKey)) {
            this.maxObservedDayIdx = currentIdx;
            this.notifiedDayKeys.add(nextKey);
            const snapshot = this.dayListeners.slice();
            for (let i = 0; i < snapshot.length; i++) {
                const entry = snapshot[i];
                if (!entry.scope.disposed) {
                    entry.listener(nextKey, now);
                }
            }
        } else if (currentIdx > this.maxObservedDayIdx) {
            this.maxObservedDayIdx = currentIdx;
        }
        this.scheduleNextBoundaryWake();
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

    private scheduleNextBoundaryWake(): void {
        this.stopWake();
        if (this.disposed || this.clock.background) return;
        const now = this.nowMs();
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
