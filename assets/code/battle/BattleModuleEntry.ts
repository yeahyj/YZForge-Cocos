import { _decorator, type Node } from 'cc';
import { parseLubanTable } from '@forge/core';
import { createCocosPrefabViewFactory } from '@forge/runtime/cocos-bridge';
import type { BattleInstallContext } from '@code/shared/contracts/app-contract';
import {
    BATTLE_ENTRY_CLASS,
    BattleAssets,
    BattleStagePageKey,
    type BattleStageParams,
    type BattleStageResult,
} from '@code/shared/contracts/battle-contract';
import { TbCrops } from '@code/shared/contracts/cfg/schema';
import { BattleStagePage } from './stage/BattleStagePage';

const { ccclass } = _decorator;

/**
 * Coarse `code-battle` Bundle Entry — NEVER loaded during main-city cold boot!
 * Lazily acquires its own Luban `TbCrops` table from `res-battle` on demand.
 */
@ccclass(BATTLE_ENTRY_CLASS)
export class BattleModuleEntry {
    install(ctx: BattleInstallContext<Node>): void {
        const { scope, ui, assets, clock, toasts, settleBattle } = ctx;

        const stageFactory = createCocosPrefabViewFactory<BattleStageParams, BattleStageResult, BattleStagePage>(
            BattleStagePage,
            {
                popupTransition: false,
            },
        );
        scope.own(
            ui.register({
                key: BattleStagePageKey,
                prefab: BattleAssets.stagePrefab,
                preloadAssets: [BattleAssets.cropsTable],
                cachePolicy: 'none',
                createView: (prefab) => {
                    const cropsTable = parseLubanTable(
                        TbCrops,
                        assets.getSync(BattleAssets.cropsTable),
                        BattleAssets.cropsTable.id,
                    );
                    return stageFactory(prefab).attachDeps({ clock, cropsTable, toasts, settleBattle });
                },
            }),
        );
    }
}
