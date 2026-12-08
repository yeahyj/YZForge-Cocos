import { _decorator, type Node } from 'cc';
import { computed } from '@forge/core';
import { registerViews } from '@forge/runtime/cocos-views';
import type { LobbyInstallContext } from '@code/shared/contracts/app-contract';
import { LOBBY_ENTRY_CLASS, LobbyRedDots } from '@code/shared/contracts/lobby-contract';
import { AccountStore } from './account/AccountStore';
import { HomePage } from './home/LobbyHomePage';
import { ShopPopup } from './shop/LobbyShopPopup';

export type LobbyViewContext = LobbyInstallContext<Node> & { readonly account: AccountStore };
const { ccclass } = _decorator;
@ccclass(LOBBY_ENTRY_CLASS)
export class LobbyModuleEntry {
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
