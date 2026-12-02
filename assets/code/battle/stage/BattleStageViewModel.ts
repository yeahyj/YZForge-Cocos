import type { ReadonlySignal } from '@forge/contracts';
import { computed, requireLubanRow } from '@forge/core';
import type { BattleStageResult } from '@code/shared/contracts/battle-contract';
import type { TbCrops } from '@code/shared/contracts/cfg/schema';
import { OrchardSimSession } from '../domain/OrchardSimSession';

/**
 * Pure TypeScript ViewModel for `BattleStagePage`.
 * Zero `'cc'` and zero `@forge/runtime` imports.
 */
export class BattleStageViewModel {
    private readonly sim: OrchardSimSession;
    readonly statusText: ReadonlySignal<string>;
    readonly basketText: ReadonlySignal<string>;
    readonly canHarvest: ReadonlySignal<boolean>;

    constructor(cropsTable: TbCrops, stageId: number) {
        const crop = requireLubanRow(cropsTable, 'plum', 'TbCrops');
        this.sim = new OrchardSimSession(crop);
        this.canHarvest = this.sim.ripe;
        this.statusText = computed(() =>
            this.sim.ripe()
                ? `第 ${stageId} 关：${crop.name}已成熟，点击采摘！`
                : `第 ${stageId} 关：${crop.name}生长中…`,
        );
        this.basketText = computed(() => {
            const count = this.sim.harvestedFruit();
            return `果篮: ${count} 颗  (预计结算 +${count * this.sim.goldPerFruit} 金币)`;
        });
    }

    tick(dtSeconds: number): void {
        this.sim.advance(dtSeconds * 1000);
    }

    harvest(): boolean {
        return this.sim.harvest();
    }

    buildResult(): BattleStageResult {
        const harvestedFruit = this.sim.harvestedFruit();
        return {
            harvestedFruit,
            earnedGold: harvestedFruit * this.sim.goldPerFruit,
        };
    }
}
