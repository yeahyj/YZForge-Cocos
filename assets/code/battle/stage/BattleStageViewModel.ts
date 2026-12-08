import type { ReadonlySignal } from '@forge/contracts';
import { computed, requireLubanRow } from '@forge/core';
import type { BattleStageParams, BattleStageResult, SettleBattle } from '@code/shared/contracts/battle-contract';
import type { TbCrops } from '@code/shared/contracts/cfg/schema';
import { OrchardSimSession } from '../domain/OrchardSimSession';

/**
 * Pure TypeScript ViewModel for `BattleStagePage`.
 * Zero `'cc'` and zero `@forge/runtime` imports.
 */
export class BattleStageViewModel {
    private readonly sim: OrchardSimSession;
    private elapsedMs = 0;
    private settled?: BattleStageResult;
    readonly statusText: ReadonlySignal<string>;
    readonly basketText: ReadonlySignal<string>;
    readonly canHarvest: ReadonlySignal<boolean>;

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

    advanceTo(elapsedMs: number): void {
        this.sim.advance(elapsedMs - this.elapsedMs);
        this.elapsedMs = elapsedMs;
    }

    harvest(): boolean {
        return this.sim.harvest();
    }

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
