import { _decorator, type Node } from 'cc';
import type { FeatureBundleInstaller } from '@forge/contracts';
import { registerViews } from '@forge/runtime/cocos-views';
import type { StartContext } from '@code/shared/contracts/app-contract';
import { StartPage } from './start/LobbyStartPage';
import { InfoPopup } from './start/LobbyInfoPopup';

const { ccclass } = _decorator;
/** 本分包统一注册入口。 */
@ccclass('lobby.LobbyModuleEntry')
export class LobbyModuleEntry implements FeatureBundleInstaller<StartContext<Node>> {
    /** 由分包加载器调用。 */
    install(ctx: StartContext<Node>): void {
        registerViews(ctx, [StartPage, InfoPopup]);
    }
}
