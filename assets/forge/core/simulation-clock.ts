import type { FixedStepClockContract, SimStepResult } from '../contracts';
import { forgeInvariant } from './errors';

// 游戏模拟的固定步长、时间倍率与命中停顿。

/** 控制固定步长、每帧最多补算步数与起始时间倍率。 */
export interface FixedStepClockOptions {
    /** 一次逻辑更新的毫秒数，默认 1000/60。 */
    readonly fixedDeltaMs?: number;
    /** 单次推进最多补算多少步，默认 8。 */
    readonly maxCatchUpSteps?: number;
    /** 初始模拟速度倍率，范围 0 至 32，默认 1。 */
    readonly initialTimeScale?: number;
}

/** 将真实帧耗时折算为固定长度的逻辑步，支持暂停、倍率和命中停顿。 */
export class FixedStepClock implements FixedStepClockContract {
    /** 每一步的模拟时长，单位毫秒。 */
    readonly fixedDeltaMs: number;
    private readonly maxCatchUpSteps: number;
    private _timeScale = 1;
    private _paused = false;
    private _hitstopRemainingMs = 0;
    private _accumulatorMs = 0;
    private _tickCount = 0;

    /** 按配置创建模拟时钟，每帧调用 step 推进。 */
    constructor(options: FixedStepClockOptions = {}) {
        const fixedDeltaMs = options.fixedDeltaMs ?? 1000 / 60;
        const maxCatchUpSteps = options.maxCatchUpSteps ?? 8;
        forgeInvariant(
            Number.isFinite(fixedDeltaMs) && fixedDeltaMs > 0,
            'FORGE_INVALID_SIM_CLOCK',
            'fixedDeltaMs must be positive and finite',
        );
        forgeInvariant(
            Number.isSafeInteger(maxCatchUpSteps) &&
                maxCatchUpSteps >= 1 &&
                Number.isFinite(fixedDeltaMs * maxCatchUpSteps),
            'FORGE_INVALID_SIM_CLOCK',
            'maxCatchUpSteps must be an integer >= 1',
        );
        this.fixedDeltaMs = fixedDeltaMs;
        this.maxCatchUpSteps = maxCatchUpSteps;
        this.setTimeScale(options.initialTimeScale ?? 1);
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
        return this._tickCount * this.fixedDeltaMs;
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
        let steps = 0;
        if (!this._paused && realDeltaMs > 0 && this._timeScale > 0) {
            const frozenMs = Math.min(realDeltaMs, this._hitstopRemainingMs);
            this._hitstopRemainingMs -= frozenMs;
            const total = this._accumulatorMs + (realDeltaMs - frozenMs) * this._timeScale;
            // 按步数而非毫秒容错，以免极小步长在不足一步时被误触发。
            const count = total / this.fixedDeltaMs;
            steps = Math.min(this.maxCatchUpSteps, Math.floor(count + 1e-12));
            this._accumulatorMs = steps === this.maxCatchUpSteps ? 0 : Math.max(0, total - steps * this.fixedDeltaMs);
            this._tickCount += steps;
        }
        return {
            steps,
            fixedDeltaMs: this.fixedDeltaMs,
            alpha: this._accumulatorMs / this.fixedDeltaMs,
            elapsedSimMs: this.elapsedSimMs,
            tickCount: this._tickCount,
        };
    }

    /** 清空累积时间与步数，开始新一轮计时。 */
    reset(): void {
        this._paused = false;
        this._hitstopRemainingMs = 0;
        this._accumulatorMs = 0;
        this._tickCount = 0;
    }
}
