import type { ReadonlySignal } from '@forge/contracts';
import { computed, requireLubanRow } from '@forge/core';
import type { BattleStageParams, BattleStageResult, SettleBattle } from '@code/shared/contracts/battle-contract';
import type { TbCrops } from '@code/shared/contracts/cfg/schema';
import { OrchardSimSession } from '../domain/OrchardSimSession';

/** 把一场果园模拟转换为按钮状态、提示文字和可持久化的结算结果。 */
export class BattleStageViewModel {
    private readonly sim: OrchardSimSession;
    private elapsedMs = 0;
    private settled?: BattleStageResult;
    /** 当前关卡和成熟状态的显示文字。 */
    readonly statusText: ReadonlySignal<string>;
    /** 果篮数量及本场预计收益的显示文字。 */
    readonly basketText: ReadonlySignal<string>;
    /** 当前是否允许采摘。 */
    readonly canHarvest: ReadonlySignal<boolean>;

    /** 传入作物表、关卡与局号，以及钱包提供的结算函数。 */
    constructor(
        cropsTable: TbCrops,
        private readonly stage: BattleStageParams,
        private readonly settleBattle: SettleBattle,
    ) {
        const crop = requireLubanRow(cropsTable, 'plum', 'TbCrops');
        this.sim = new OrchardSimSession(crop);
        this.canHarvest = this.sim.ripe;
        this.statusText = computed(() =>
            this.sim.ripe()
                ? `第 ${stage.stageId} 关：${crop.name}已成熟，点击采摘！`
                : `第 ${stage.stageId} 关：${crop.name}生长中…`,
        );
        this.basketText = computed(() => {
            const count = this.sim.harvestedFruit();
            return `果篮: ${count} 颗  (预计结算 +${count * this.sim.goldPerFruit} 金币)`;
        });
    }

    /** 传入本场累计的前台毫秒数，ViewModel 会算出本次需要推进的时间。 */
    advanceTo(elapsedMs: number): void {
        this.sim.advance(elapsedMs - this.elapsedMs);
        this.elapsedMs = elapsedMs;
    }

    /** 尝试采摘一轮，返回是否成功。 */
    harvest(): boolean {
        return this.sim.harvest();
    }

    /** 提交本场奖励并缓存结果。重复点击复用同一结果，存档抛错时可原局重试。 */
    settle(): BattleStageResult {
        if (this.settled) return this.settled;
        const harvestedFruit = this.sim.harvestedFruit();
        const result = {
            runId: this.stage.runId,
            harvestedFruit,
            earnedGold: harvestedFruit * this.sim.goldPerFruit,
        };
        this.settled = { ...result, settlement: this.settleBattle(result) };
        return this.settled;
    }
}
