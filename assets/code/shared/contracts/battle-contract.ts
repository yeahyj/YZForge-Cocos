import { defineAssetKey, defineViewKey } from '@forge/contracts';

/** 战斗逻辑所在的 Creator 代码分包名。 */
export const BATTLE_CODE_BUNDLE = 'code-battle';
/** 战斗分包加载完成后要查找的 ccclass 注册名。 */
export const BATTLE_ENTRY_CLASS = 'battle.BattleModuleEntry';

/** 打开果园时提供的关卡和本局持久化标识。 */
export interface BattleStageParams {
    /** 要进入的关卡编号。 */
    readonly stageId: number;
    /** 由钱包预留的局号，重试结算时复用。 */
    readonly runId: number;
}

/** 待提交的原局奖励。发生旧单歧义时也用这份数据保留玩家收益。 */
export interface BattleReward {
    /** 发奖绑定的局号。 */
    readonly runId: number;
    /** 本场应结算的金币数。 */
    readonly earnedGold: number;
    /** 本场实际采摘的果实数。 */
    readonly harvestedFruit: number;
}

/** credited 表示本次到账，already-credited 表示此前已到账，pending-recovery 表示已留档待核对，no-reward 表示本场没有奖励。 */
export type BattleSettlement = 'credited' | 'already-credited' | 'pending-recovery' | 'no-reward';
/** 果园关闭时交还给打开方的原局数据与结算状态。 */
export interface BattleStageResult extends BattleReward {
    /** 显示新增金币前检查此值是否为 credited。 */
    readonly settlement: BattleSettlement;
}
/** 战斗向启动层提交奖励的同步端口，返回本次实际结算状态。 */
export type SettleBattle = (reward: BattleReward) => BattleSettlement;

/** 跨包打开果园的类型化键，参数为 BattleStageParams，完成时携带 BattleStageResult。 */
export const BattleStagePageKey = defineViewKey<BattleStageParams, BattleStageResult, 'page'>(
    'battle.stage-page',
    'page',
);

/** 果园界面及配表使用的资源键。 */
export const BattleAssets = Object.freeze({
    /** 果园页面根预制体。 */
    stagePrefab: defineAssetKey<'Prefab'>('battle/stage-prefab', 'res-battle', 'prefabs/BattleStagePage', 'Prefab'),
    /** 战斗分包中的作物 JSON 表。 */
    cropsTable: defineAssetKey<'JsonAsset'>('battle/crops', 'res-battle', 'config/crops', 'JsonAsset'),
});
