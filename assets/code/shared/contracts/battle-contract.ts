import { defineAssetKey, defineViewKey } from '@forge/contracts';

export const BATTLE_CODE_BUNDLE = 'code-battle';
export const BATTLE_ENTRY_CLASS = 'battle.BattleModuleEntry';

export interface BattleStageParams {
    readonly stageId: number;
    readonly runId: number;
}

export interface BattleStageResult {
    readonly runId: number;
    readonly earnedGold: number;
    readonly harvestedFruit: number;
}

export type SettleBattle = (result: BattleStageResult) => void;

export const BattleStagePageKey = defineViewKey<BattleStageParams, BattleStageResult, 'page'>(
    'battle.stage-page',
    'page',
);

export const BattleAssets = Object.freeze({
    stagePrefab: defineAssetKey<'Prefab'>('battle/stage-prefab', 'res-battle', 'prefabs/BattleStagePage', 'Prefab'),
    cropsTable: defineAssetKey<'JsonAsset'>('battle/crops', 'res-battle', 'config/crops', 'JsonAsset'),
});
