import { _decorator, type Node } from 'cc';
import { registerViews } from '@forge/runtime/cocos-views';
import type { FeatureBundleInstaller } from '@forge/contracts';
import type { BattleInstallContext } from '@code/shared/contracts/app-contract';
import { BATTLE_ENTRY_CLASS } from '@code/shared/contracts/battle-contract';
import { StagePage } from './stage/BattleStagePage.ts';
const { ccclass } = _decorator;
/** 战斗代码分包的安装入口，首次打开战斗页面时由启动层创建。 */
@ccclass(BATTLE_ENTRY_CLASS)
export class BattleModuleEntry implements FeatureBundleInstaller<BattleInstallContext<Node>> {
    /** 用启动层传来的时钟、结算端口和资源缓存注册果园页面。 */
    install(ctx: BattleInstallContext<Node>): void {
        registerViews(ctx, [StagePage]);
    }
}
