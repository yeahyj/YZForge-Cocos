import { LobbyAssets, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
import type { LobbyViewContext } from '../LobbyModuleEntry';
import { definePopup } from '@forge/runtime/cocos-views';
import { _decorator } from 'cc';
import type { ViewSessionHandle } from '@forge/contracts';
import { effect } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { TbShopItems } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';
import { LobbyShopPopupBinding } from './LobbyShopPopupBinding';
import { LobbyShopViewModel } from './LobbyShopViewModel';

const { ccclass } = _decorator;

/** 商店挂载时所需的数据，由弹窗声明的 prepare 填齐。 */
export interface LobbyShopDeps {
    /** 执行兑换和每日领取的账户。 */
    readonly account: AccountStore;
    /** 包含每日补给与钻石袋价格的配置表。 */
    readonly shopTable: TbShopItems;
    /** 向玩家显示操作结果。 */
    readonly toasts: ToastPort;
}

/** 补给商店弹窗。订阅 ViewModel 并显示本次购买、领取或核对的反馈。 */
@ccclass('lobby.LobbyShopPopup')
export class LobbyShopPopup extends LobbyShopPopupBinding<void, void, LobbyShopDeps> {
    /** 启用框架内置的弹窗缩放淡入淡出。 */
    protected override enableDefaultPopupTransition = true;

    /** 把报价和可购买状态绑定到控件，监听领取、兑换和关闭按钮。 */
    protected override onBind(session: ViewSessionHandle<void, void>, deps: LobbyShopDeps): void {
        const { account, shopTable, toasts } = deps;
        const vm = new LobbyShopViewModel(account, shopTable);

        this.lblTitle.string = '补给商店';

        effect(() => {
            this.lblSummary.string = vm.summaryText();
            this.lblClaimFree.string = vm.freeButtonCaption();
            this.btnClaimFree.interactable = vm.dailyStatus() !== 'claimed';
            this.lblBuyPack.string = vm.packButtonCaption();
            this.btnBuyPack.interactable = vm.canBuyPack();
        }, session.scope);

        this.bindClick(this.btnClaimFree, () => {
            toasts.show(vm.claimFree().toast);
        });
        this.bindClick(this.btnBuyPack, () => {
            try {
                toasts.show(vm.buyPack().toast);
            } catch (error) {
                console.error('[Shop] Cannot save exchange', error);
                toasts.show('本次兑换暂未确认，请检查存档后重试');
            }
        });
        this.bindClick(this.btnClose, () => {
            void session.finish();
        });
    }
}

/** 商店弹窗的注册声明，在打开时加载商品表并准备账户和提示服务。 */
export const ShopPopup = definePopup({
    key: LobbyShopPopupKey,
    prefab: LobbyAssets.shopPrefab,
    component: LobbyShopPopup,
    tests: ['tests/starter-slices.test.ts', 'tools/forge/preview-smoke.mjs'],
    cache: 'keepOne',
    tables: { shopTable: [LobbyAssets.shopItemsTable, TbShopItems] },
    prepare({ account, toasts }: LobbyViewContext, _params, tables) {
        return { account, toasts, ...tables };
    },
});
