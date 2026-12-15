import type { FixedStepClockContract, ScopeContract, SimStepResult } from '../contracts';
import { forgeInvariant } from './errors.ts';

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
    private baseScale = 1;
    private readonly factors = new Set<{ factor: number }>();
    private pauseCount = 0;
    private _timeScale = 1;
    private _paused = false;
    private _hitstopRemainingMs = 0;
    private _accumulatorMs = 0;
    private _tickCount = 0;
    private _droppedSteps = 0;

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
        return this._paused || this.pauseCount > 0;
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

    /** 自重置以来累计舍弃的整步数。 */
    get droppedSteps(): number {
        return this._droppedSteps;
    }

    /** 暂停或恢复模拟累积。 */
    setPaused(paused: boolean): void {
        this._paused = paused;
    }

    /** 设置基础倍率，0 表示停止推进。 */
    setTimeScale(scale: number): void {
        this.checkScale(scale);
        this.baseScale = scale;
        this.refreshScale();
    }

    private checkScale(scale: number): void {
        forgeInvariant(
            Number.isFinite(scale) && scale >= 0 && scale <= 32,
            'FORGE_INVALID_TIMESCALE',
            '0 <= scale <= 32',
        );
    }

    private refreshScale(): void {
        let value = this.baseScale;
        for (const entry of this.factors) {
            if (entry.factor === 0) {
                value = 0;
                break;
            }
            value *= entry.factor;
        }
        this._timeScale = Math.min(32, value);
    }

    /** 暂停只影响本时钟。多个窗口分别暂停时，一个关闭不会提前恢复另一个的暂停。 */
    pause(owner: ScopeContract): () => void {
        const off = this.untilDisposed(owner, () => this.pauseCount--);
        this.pauseCount++;
        return off;
    }

    /** 按作用域叠加速率，解绑时用仍生效的倍率重新计算，允许无序释放。 */
    multiplyTimeScale(factor: number, owner: ScopeContract): () => void {
        this.checkScale(factor);
        const entry = { factor };
        const off = this.untilDisposed(owner, () => {
            this.factors.delete(entry);
            this.refreshScale();
        });
        this.factors.add(entry);
        this.refreshScale();
        return off;
    }

    private untilDisposed(owner: ScopeContract, release: () => void) {
        let active = true;
        const stop = () => {
            if (!active) return;
            active = false;
            detach();
            release();
        };
        const detach = owner.onDispose(stop);
        return stop;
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
        let droppedSteps = 0;
        if (!this.paused && realDeltaMs > 0 && this._timeScale > 0) {
            const frozenMs = Math.min(realDeltaMs, this._hitstopRemainingMs);
            const total = this._accumulatorMs + (realDeltaMs - frozenMs) * this._timeScale;
            // 按步数而非毫秒容错，以免极小步长在不足一步时被误触发。
            const count = total / this.fixedDeltaMs;
            const available = Math.floor(count + 1e-12);
            steps = Math.min(this.maxCatchUpSteps, available);
            droppedSteps = available - steps;
            forgeInvariant(
                Number.isSafeInteger(this._droppedSteps + droppedSteps) &&
                    Number.isSafeInteger(this._tickCount + steps),
                'FORGE_INVALID_DELTA',
                'Step count exceeds the safe integer range',
            );
            this._hitstopRemainingMs -= frozenMs;
            // 只舍弃超预算的整步。即使恰好用完预算，也必须保留余量供插值和下一帧使用。
            this._accumulatorMs = Math.max(0, count - available) * this.fixedDeltaMs;
            this._tickCount += steps;
            this._droppedSteps += droppedSteps;
        }
        return {
            steps,
            droppedSteps,
            fixedDeltaMs: this.fixedDeltaMs,
            alpha: this._accumulatorMs / this.fixedDeltaMs,
            elapsedSimMs: this.elapsedSimMs,
            tickCount: this._tickCount,
        };
    }

    /** 清空累积时间、步数与手动暂停。外层作用域持有的暂停与倍率继续生效。 */
    reset(): void {
        this._paused = false;
        this._hitstopRemainingMs = 0;
        this._accumulatorMs = 0;
        this._tickCount = 0;
        this._droppedSteps = 0;
    }
}
