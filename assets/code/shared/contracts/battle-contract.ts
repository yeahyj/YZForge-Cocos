import { defineAssetKey, defineViewKey } from '@forge/contracts';

export const BATTLE_CODE_BUNDLE = 'code-battle';
export const BATTLE_ENTRY_CLASS = 'battle.BattleModuleEntry';

export interface BattleStageParams {
    readonly stageId: number;
    readonly runId: number;
}

export interface BattleReward {
    readonly runId: number;
    readonly earnedGold: number;
    readonly harvestedFruit: number;
}

export type BattleSettlement = 'credited' | 'already-credited' | 'pending-recovery' | 'no-reward';
export interface BattleStageResult extends BattleReward {
    readonly settlement: BattleSettlement;
}
export type SettleBattle = (reward: BattleReward) => BattleSettlement;

export const BattleStagePageKey = defineViewKey<BattleStageParams, BattleStageResult, 'page'>(
    'battle.stage-page',
    'page',
);

export const BattleAssets = Object.freeze({
    stagePrefab: defineAssetKey<'Prefab'>('battle/stage-prefab', 'res-battle', 'prefabs/BattleStagePage', 'Prefab'),
    cropsTable: defineAssetKey<'JsonAsset'>('battle/crops', 'res-battle', 'config/crops', 'JsonAsset'),
});
