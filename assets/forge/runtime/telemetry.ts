import type { RuntimeTiming, TimingPhase } from '../contracts';
import { forgeInvariant } from '../core/errors';

export interface TimingSample {
    stage(phase: TimingPhase): void;
    cache(value: RuntimeTiming['cache']): void;
    end(outcome: RuntimeTiming['outcome']): void;
}

/** Each runtime owns a bounded ring. Disabling collection bypasses the clock and all sample allocation. */
export class RuntimeTelemetry {
    private readonly ring: RuntimeTiming[] = [];
    private cursor = 0;
    constructor(
        private readonly capacity = 256,
        private readonly now: () => number = () => performance.now(),
        public enabled = true,
    ) {
        forgeInvariant(
            Number.isSafeInteger(capacity) && capacity > 0,
            'FORGE_TELEMETRY_CAPACITY',
            'Expected a positive timing capacity',
        );
    }
    begin(kind: RuntimeTiming['kind'], key: string): TimingSample | undefined {
        if (!this.enabled) return undefined;
        const start = this.now();
        const phases: { phase: TimingPhase; elapsedMs: number }[] = [];
        let cache: RuntimeTiming['cache'] = null,
            done = false;
        return {
            stage: (phase) => {
                if (!done) phases.push(Object.freeze({ phase, elapsedMs: Math.max(0, this.now() - start) }));
            },
            cache: (value) => {
                if (!done) cache = value;
            },
            end: (outcome) => {
                if (done) return;
                done = true;
                if (!this.enabled) return;
                const record = Object.freeze({
                    kind,
                    key,
                    outcome,
                    cache,
                    startedAtMs: start,
                    durationMs: Math.max(0, this.now() - start),
                    phases: Object.freeze(phases),
                });
                this.ring[this.cursor] = record;
                this.cursor = (this.cursor + 1) % this.capacity;
            },
        };
    }
    inspect(domain: 'ui' | 'asset'): readonly RuntimeTiming[] {
        const ordered =
            this.ring.length === this.capacity
                ? [...this.ring.slice(this.cursor), ...this.ring.slice(0, this.cursor)]
                : this.ring;
        return Object.freeze(ordered.filter((entry) => entry.kind.startsWith(domain + '.')));
    }
}
