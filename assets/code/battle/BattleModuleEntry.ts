import { _decorator, type Node } from 'cc';
import { registerViews } from '@forge/runtime/cocos-views';
import type { BattleInstallContext } from '@code/shared/contracts/app-contract';
import { BATTLE_ENTRY_CLASS } from '@code/shared/contracts/battle-contract';
import { StagePage } from './stage/BattleStagePage';
const { ccclass } = _decorator;
@ccclass(BATTLE_ENTRY_CLASS)
export class BattleModuleEntry {
    install(ctx: BattleInstallContext<Node>): void {
        registerViews(ctx, [StagePage]);
    }
}
