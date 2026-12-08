import type { FixedStepClockContract, SimStepResult } from '../contracts';
import { forgeInvariant } from './errors';

/* ============================================================================
 * Track 3: Gameplay Simulation Clock (Timescale + Hitstop + Fixed Step)
 * ========================================================================== */

export interface FixedStepClockOptions {
    readonly fixedDeltaMs?: number;
    readonly maxCatchUpSteps?: number;
    readonly initialTimeScale?: number;
}

export class FixedStepClock implements FixedStepClockContract {
    readonly fixedDeltaMs: number;
    private readonly maxCatchUpSteps: number;
    private _timeScale: number;
    private _paused = false;
    private _hitstopRemainingMs = 0;
    private _accumulatorMs = 0;
    private _elapsedSimMs = 0;
    private _tickCount = 0;

    constructor(options: FixedStepClockOptions = {}) {
        const fixedDeltaMs = options.fixedDeltaMs ?? 1000 / 60;
        const maxCatchUpSteps = options.maxCatchUpSteps ?? 8;
        const initialTimeScale = options.initialTimeScale ?? 1;
        forgeInvariant(
            Number.isFinite(fixedDeltaMs) && fixedDeltaMs > 0,
            'FORGE_INVALID_SIM_CLOCK',
            'fixedDeltaMs must be positive and finite',
        );
        forgeInvariant(
            Number.isInteger(maxCatchUpSteps) && maxCatchUpSteps >= 1,
            'FORGE_INVALID_SIM_CLOCK',
            'maxCatchUpSteps must be an integer >= 1',
        );
        forgeInvariant(
            Number.isFinite(initialTimeScale) && initialTimeScale >= 0,
            'FORGE_INVALID_SIM_CLOCK',
            'initialTimeScale must be >= 0',
        );
        this.fixedDeltaMs = fixedDeltaMs;
        this.maxCatchUpSteps = maxCatchUpSteps;
        this._timeScale = initialTimeScale;
    }

    get timeScale(): number {
        return this._timeScale;
    }

    get paused(): boolean {
        return this._paused;
    }

    get hitstopRemainingMs(): number {
        return this._hitstopRemainingMs;
    }

    get elapsedSimMs(): number {
        return this._elapsedSimMs;
    }

    get tickCount(): number {
        return this._tickCount;
    }

    setPaused(paused: boolean): void {
        this._paused = paused;
    }

    setTimeScale(scale: number): void {
        forgeInvariant(
            Number.isFinite(scale) && scale >= 0 && scale <= 32,
            'FORGE_INVALID_TIMESCALE',
            '0 <= scale <= 32',
        );
        this._timeScale = scale;
    }

    hitstop(durationMs: number): void {
        forgeInvariant(Number.isFinite(durationMs) && durationMs >= 0, 'FORGE_INVALID_HITSTOP', 'durationMs >= 0');
        if (durationMs > this._hitstopRemainingMs) {
            this._hitstopRemainingMs = durationMs;
        }
    }

    step(realDeltaMs: number): SimStepResult {
        forgeInvariant(Number.isFinite(realDeltaMs) && realDeltaMs >= 0, 'FORGE_INVALID_DELTA', 'realDeltaMs >= 0');
        if (this._paused || realDeltaMs === 0 || this._timeScale === 0) {
            return {
                steps: 0,
                fixedDeltaMs: this.fixedDeltaMs,
                alpha: this._accumulatorMs / this.fixedDeltaMs,
                elapsedSimMs: this._elapsedSimMs,
                tickCount: this._tickCount,
            };
        }

        // Drain unscaled freeze-frame hitstop first
        let effectiveRealMs = realDeltaMs;
        if (this._hitstopRemainingMs > 0) {
            if (effectiveRealMs <= this._hitstopRemainingMs) {
                this._hitstopRemainingMs -= effectiveRealMs;
                return {
                    steps: 0,
                    fixedDeltaMs: this.fixedDeltaMs,
                    alpha: this._accumulatorMs / this.fixedDeltaMs,
                    elapsedSimMs: this._elapsedSimMs,
                    tickCount: this._tickCount,
                };
            }
            effectiveRealMs -= this._hitstopRemainingMs;
            this._hitstopRemainingMs = 0;
        }

        const scaledMs = effectiveRealMs * this._timeScale;
        const maxAccum = this.fixedDeltaMs * this.maxCatchUpSteps;
        this._accumulatorMs = Math.min(maxAccum, this._accumulatorMs + scaledMs);

        let steps = 0;
        while (this._accumulatorMs + 1e-9 >= this.fixedDeltaMs && steps < this.maxCatchUpSteps) {
            this._accumulatorMs = Math.max(0, this._accumulatorMs - this.fixedDeltaMs);
            this._elapsedSimMs += this.fixedDeltaMs;
            this._tickCount++;
            steps++;
        }

        return {
            steps,
            fixedDeltaMs: this.fixedDeltaMs,
            alpha: Math.min(0.999999, Math.max(0, this._accumulatorMs / this.fixedDeltaMs)),
            elapsedSimMs: this._elapsedSimMs,
            tickCount: this._tickCount,
        };
    }

    reset(): void {
        this._paused = false;
        this._hitstopRemainingMs = 0;
        this._accumulatorMs = 0;
        this._elapsedSimMs = 0;
        this._tickCount = 0;
    }
}
