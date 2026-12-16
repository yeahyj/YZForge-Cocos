import { defineAssetKey, defineViewKey, type AssetKey, type ReadonlySignal } from '@forge/contracts';

/** 战斗逻辑所在的 Creator 代码分包名。 */
export const BATTLE_CODE_BUNDLE = 'code-battle';
/** 战斗分包加载完成后要查找的 ccclass 注册名。 */
export const BATTLE_ENTRY_CLASS = 'battle.BattleModuleEntry';

/** 示例果园两个相邻工位之间的移动耗时。大厅预计首次采摘时间时也要计入这段路程。 */
export const ORCHARD_LANE_MS = 1000;

/** 打开果园时提供的关卡和本局持久化标识。 */
export interface BattleStageParams {
    /** 要进入的关卡编号（对应 TbCrops.stageId）。 */
    readonly stageId: number;
    /** 由钱包预留的局号，重试结算时复用。 */
    readonly runId: number;
}

/** 待提交的原局奖励。收据损坏时也用这份数据保留玩家收益。 */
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
/** 果园只读取金币余额，按原局号提交奖励。 */
export interface BattleWallet {
    readonly gold: ReadonlySignal<number>;
    settleBattle(reward: BattleReward): BattleSettlement;
}

/** 跨包打开果园的类型化键，参数为 BattleStageParams，完成时携带 BattleStageResult。 */
export const BattleStagePageKey = defineViewKey<BattleStageParams, BattleStageResult, 'page'>(
    'battle.stage-page',
    'page',
);

/** 果园界面、果树贴图与作物配表使用的资源键。 */
export const BattleAssets = Object.freeze({
    /** 果园页面根预制体。 */
    stagePrefab: defineAssetKey<'Prefab'>('battle/stage-prefab', 'res-battle', 'prefabs/BattleStagePage', 'Prefab'),
    /** 战斗分包中的作物 JSON 表。 */
    cropsTable: defineAssetKey<'JsonAsset'>('battle/crops', 'res-battle', 'config/crops', 'JsonAsset'),
    /** 生长阶段的开花果树。 */
    treeGrowing: defineAssetKey<'SpriteFrame'>(
        'battle/tree-growing',
        'res-battle',
        'textures/tree_growing/spriteFrame',
        'SpriteFrame',
    ),
    /** 成熟青梅树。 */
    treeRipePlum: defineAssetKey<'SpriteFrame'>(
        'battle/tree-ripe-plum',
        'res-battle',
        'textures/tree_ripe_plum/spriteFrame',
        'SpriteFrame',
    ),
    /** 成熟蜜桃树。 */
    treeRipePeach: defineAssetKey<'SpriteFrame'>(
        'battle/tree-ripe-peach',
        'res-battle',
        'textures/tree_ripe_peach/spriteFrame',
        'SpriteFrame',
    ),
    /** 成熟金橙树。 */
    treeRipeOrange: defineAssetKey<'SpriteFrame'>(
        'battle/tree-ripe-orange',
        'res-battle',
        'textures/tree_ripe_orange/spriteFrame',
        'SpriteFrame',
    ),
});

const ripeTreeMap = new Map([
    ['plum', BattleAssets.treeRipePlum],
    ['peach', BattleAssets.treeRipePeach],
    ['orange', BattleAssets.treeRipeOrange],
]);

/** 将作物表的 spriteKey 解析为成熟果树的 SpriteFrame 资源键。 */
export function resolveRipeTreeAsset(spriteKey: string): AssetKey<'SpriteFrame'> {
    return ripeTreeMap.get(spriteKey) ?? BattleAssets.treeRipePlum;
}
