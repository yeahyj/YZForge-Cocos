import { _decorator, type Node } from 'cc';
import { acquireLubanTable } from '@forge/runtime';
import { createCocosPrefabViewFactory } from '@forge/runtime/cocos-bridge';
import type { FeatureBundleInstallContext, FeatureBundleInstaller } from '@code/shared/contracts/app-contract';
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
export class BattleModuleEntry implements FeatureBundleInstaller<Node> {
    async install(ctx: FeatureBundleInstallContext<Node>): Promise<void> {
        const { rootScope, ui, assets, toasts } = ctx;
        const cropsTable = await acquireLubanTable(assets, BattleAssets.cropsTable, TbCrops, rootScope);
        if (rootScope.disposed) return;

        const stageFactory = createCocosPrefabViewFactory<BattleStageParams, BattleStageResult, BattleStagePage>(
            BattleStagePage,
            {
                popupTransition: false,
                onCreated: (view) => {
                    view.attachDeps({ cropsTable, toasts });
                },
            },
        );
        rootScope.own(
            ui.register({
                key: BattleStagePageKey,
                prefab: BattleAssets.stagePrefab,
                cachePolicy: 'none',
                createView: (prefab) => stageFactory(prefab),
            }),
        );
    }
}
