import type { RuntimeTiming, TimingPhase } from '../contracts';
import { forgeInvariant } from '../core/errors.ts';

/** 一次可分阶段记录的计时会话，通过 end 结束并写入采样器。 */
export interface TimingSample {
    /** 记录到达阶段时相对开始的毫秒数。 */
    stage(phase: TimingPhase): void;
    /** 注明本次是冷加载、命中缓存、复用或合并在途请求。 */
    cache(value: RuntimeTiming['cache']): void;
    /** 按成功、失败或取消的结果完成样本，重复调用只记录一次。 */
    end(outcome: RuntimeTiming['outcome']): void;
}

/** 用固定容量保存最近的 UI 和资源耗时，可按领域查询慢操作。 */
export class RuntimeTelemetry {
    private readonly ring: RuntimeTiming[] = [];
    private cursor = 0;
    /** 可指定记录容量、毫秒时钟与开关，容量默认 256。 */
    constructor(
        private readonly capacity = 256,
        private readonly now: () => number = () => performance.now(),
        /** 控制是否收集耗时样本，可在运行时关闭采样。 */
        public enabled = true,
    ) {
        forgeInvariant(
            Number.isSafeInteger(capacity) && capacity > 0,
            'FORGE_TELEMETRY_CAPACITY',
            'Expected a positive timing capacity',
        );
    }
    /** 开始记录某个资源或视图操作。采集关闭时返回 undefined。 */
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
    /** 查看最近 UI 或资源操作的样本，按记录顺序返回。 */
    inspect(domain: 'ui' | 'asset'): readonly RuntimeTiming[] {
        const records: RuntimeTiming[] = [];
        const start = this.ring.length === this.capacity ? this.cursor : 0;
        const prefix = domain + '.';
        for (let i = 0; i < this.ring.length; i++) {
            const sample = this.ring[(start + i) % this.capacity];
            if (sample.kind.startsWith(prefix)) records.push(sample);
        }
        return Object.freeze(records);
    }
}
