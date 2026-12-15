import { _decorator, type Node } from 'cc';
import { registerViews } from '@forge/runtime/cocos-views';
import type { FeatureBundleInstaller } from '@forge/contracts';
import type { LobbyInstallContext } from '@code/shared/contracts/app-contract';
import { LOBBY_ENTRY_CLASS } from '@code/shared/contracts/lobby-contract';
import { AccountStore } from './account/AccountStore.ts';
import { HomePage } from './home/LobbyHomePage.ts';
import { ShopPopup } from './shop/LobbyShopPopup.ts';

/** 大厅分包完成安装后的上下文，比启动参数多一个处理商店业务的 AccountStore。 */
export type LobbyViewContext = LobbyInstallContext<Node> & { readonly account: AccountStore };
const { ccclass } = _decorator;
/** 大厅代码分包的安装入口。 */
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry implements FeatureBundleInstaller<LobbyInstallContext<Node>> {
    /** 组装账户并在分包作用域内注册大厅与补给商店；红点由大厅读取商品表后数据驱动绑定。 */
    install(ctx: LobbyInstallContext<Node>): void {
        const account = new AccountStore(ctx.wallet, () => ctx.calendarClock.dayKey());
        registerViews({ ...ctx, account }, [HomePage, ShopPopup]);
    }
}
