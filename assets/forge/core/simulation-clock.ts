import type { FixedStepClockContract, SimStepResult } from '../contracts';
import { forgeInvariant } from './errors';

// 游戏模拟的固定步长、时间倍率与命中停顿。

/** 控制固定步长、每帧最多补算步数与起始时间倍率。 */
export interface FixedStepClockOptions {
    /** 一次逻辑更新的毫秒数，默认 1000/60。 */
    readonly fixedDeltaMs?: number;
    /** 单次推进最多补算多少步，默认 8。 */
    readonly maxCatchUpSteps?: number;
    /** 初始模拟速度倍率，默认 1。 */
    readonly initialTimeScale?: number;
}

/** 将真实帧耗时折算为固定长度的逻辑步，支持暂停、倍率和命中停顿。 */
export class FixedStepClock implements FixedStepClockContract {
    /** 每一步的模拟时长，单位毫秒。 */
    readonly fixedDeltaMs: number;
    private readonly maxCatchUpSteps: number;
    private _timeScale: number;
    private _paused = false;
    private _hitstopRemainingMs = 0;
    private _accumulatorMs = 0;
    private _elapsedSimMs = 0;
    private _tickCount = 0;

    /** 按配置创建模拟时钟，每帧调用 step 推进。 */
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

    /** 当前模拟时间倍率。 */
    get timeScale(): number {
        return this._timeScale;
    }

    /** 当前是否暂停。 */
    get paused(): boolean {
        return this._paused;
    }

    /** 剩余的未缩放顿帧时间，单位毫秒。 */
    get hitstopRemainingMs(): number {
        return this._hitstopRemainingMs;
    }

    /** 累计模拟毫秒数。 */
    get elapsedSimMs(): number {
        return this._elapsedSimMs;
    }

    /** 累计固定步数。 */
    get tickCount(): number {
        return this._tickCount;
    }

    /** 暂停或恢复模拟累积。 */
    setPaused(paused: boolean): void {
        this._paused = paused;
    }

    /** 设置模拟时间倍率，0 表示停止推进。 */
    setTimeScale(scale: number): void {
        forgeInvariant(
            Number.isFinite(scale) && scale >= 0 && scale <= 32,
            'FORGE_INVALID_TIMESCALE',
            '0 <= scale <= 32',
        );
        this._timeScale = scale;
    }

    /** 冻结模拟指定的前台真实毫秒数，用于命中停顿。 */
    hitstop(durationMs: number): void {
        forgeInvariant(Number.isFinite(durationMs) && durationMs >= 0, 'FORGE_INVALID_HITSTOP', 'durationMs >= 0');
        if (durationMs > this._hitstopRemainingMs) {
            this._hitstopRemainingMs = durationMs;
        }
    }

    /** 传入本帧真实经过的毫秒数，得到需要执行的步数及插值比例。 */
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

    /** 清空累积时间与步数，开始新一轮计时。 */
    reset(): void {
        this._paused = false;
        this._hitstopRemainingMs = 0;
        this._accumulatorMs = 0;
        this._elapsedSimMs = 0;
        this._tickCount = 0;
    }
}
