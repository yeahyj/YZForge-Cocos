import { _decorator, type Node } from 'cc';
import { computed } from '@forge/core';
import { registerViews } from '@forge/runtime/cocos-views';
import type { LobbyInstallContext } from '@code/shared/contracts/app-contract';
import { LOBBY_ENTRY_CLASS, LobbyRedDots } from '@code/shared/contracts/lobby-contract';
import { AccountStore } from './account/AccountStore';
import { HomePage } from './home/LobbyHomePage';
import { ShopPopup } from './shop/LobbyShopPopup';

/** 大厅分包完成安装后的上下文，比启动参数多一个处理商店业务的 AccountStore。 */
export type LobbyViewContext = LobbyInstallContext<Node> & { readonly account: AccountStore };
const { ccclass } = _decorator;
/** 大厅代码分包的安装入口。 */
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry {
    /** 组装账户与每日红点，并在分包作用域内注册大厅和商店。 */
    install(ctx: LobbyInstallContext<Node>): void {
        const account = new AccountStore(ctx.wallet, () => ctx.calendarClock.dayKey());
        ctx.redDots.bindSignal(
            LobbyRedDots.shopFree,
            computed(() => account.canClaimDailyFree()),
            ctx.scope,
        );
        registerViews({ ...ctx, account }, [HomePage, ShopPopup]);
    }
}
