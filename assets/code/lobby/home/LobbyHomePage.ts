import type { LobbyViewContext } from '../LobbyModuleEntry';
import { watchCocosViewport } from '@forge/runtime/cocos-bridge';
import { definePage } from '@forge/runtime/cocos-views';
import { _decorator, Color, Sprite, view, type Button, type Node } from 'cc';
import type { RedDotEngineContract, UIManagerContract, ViewSessionHandle } from '@forge/contracts';
import { computed, effect } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { BattleStagePageKey, type BattleStageParams } from '@code/shared/contracts/battle-contract';
import { TbShopItems } from '@code/shared/contracts/cfg/schema';
import { LobbyAssets, LobbyHomePageKey, LobbyRedDots, LobbyShopPopupKey } from '@code/shared/contracts/lobby-contract';
import type { AccountStore } from '../account/AccountStore';
import { LobbyHomePageBinding } from './LobbyHomePageBinding.ts';
import { LobbyHomeViewModel, StageCatalog } from './LobbyHomeViewModel.ts';

const { ccclass } = _decorator;

const ACTIVE_TAB_TINT = new Color(255, 214, 96, 255);
const IDLE_TAB_TINT = new Color(255, 255, 255, 238);
const ACTIVE_TAB_TEXT = new Color(92, 42, 8, 255);
const IDLE_TAB_TEXT = new Color(110, 74, 46, 255);

/** 大厅页面在挂载时收到的服务。 */
export interface LobbyHomeDeps {
    /** 提供金币、钻石、商店规则检查与新操作编号。 */
    readonly account: AccountStore;
    /** 商品配置表，用于数据驱动商店免费红点。 */
    readonly shopTable: TbShopItems;
    /** 大厅分包的轻量关卡索引。 */
    readonly stages: StageCatalog;
    /** 打开商店弹窗或进入果园。 */
    readonly ui: UIManagerContract<Node>;
    /** 把商店免费补给资格显示为红点。 */
    readonly redDots: RedDotEngineContract<Node>;
    /** 显示加载失败或奖励到账的短提示。 */
    readonly toasts: ToastPort;
}

/** 大厅页面组件，展示钱包 HUD、关卡选择器、数据驱动红点与商店/果园入口。 */
@ccclass('lobby.LobbyHomePage')
export class LobbyHomePage extends LobbyHomePageBinding<void, void, LobbyHomeDeps> {
    /** 订阅当前会话的钱包与关卡数据，连接红点与各按钮点击处理。 */
    protected override onBind(session: ViewSessionHandle<void, void>, deps: LobbyHomeDeps): void {
        const { account, shopTable, ui, redDots, toasts } = deps;
        const vm = new LobbyHomeViewModel(account, deps.stages);

        this.lblTitle.string = '阳光果园';

        const applyViewportLayout = () => {
            const vis = view.getVisibleSize();
            const wide = vis.width >= 960;
            this.nodeBrand.active = wide;
            if (wide) {
                const half = vis.width * 0.5;
                this.nodeBrand.setPosition(-half + 205, 0, 0);
                this.nodeWalletGroup.setPosition(half - 292, 0, 0);
            } else {
                this.nodeWalletGroup.setPosition(0, 0, 0);
            }
            const hudScale = Math.min(1, (vis.width - 28) / 536);
            this.nodeWalletGroup.setScale(hudScale, hudScale, 1);
            const centerScale = Math.min(1, (vis.width - 24) / 584);
            this.nodeHeroCrest.setScale(centerScale, centerScale, 1);
            this.nodeStageDeck.setScale(centerScale, centerScale, 1);
        };
        applyViewportLayout();
        watchCocosViewport(session.scope, applyViewportLayout, this.node, false);

        this.bindText(this.lblGold, vm.goldText);
        this.bindText(this.lblDiamonds, vm.diamondsText);
        this.bindText(this.lblPlay, vm.playCaption);
        this.bindText(this.lblStageHint, vm.stageHint);

        const stageTabs = [
            { button: this.btnStage1, label: this.lblStage1 },
            { button: this.btnStage2, label: this.lblStage2 },
            { button: this.btnStage3, label: this.lblStage3 },
        ] as const;
        stageTabs.forEach(({ button, label }, index) => {
            this.bindVisible(button.node, () => !!vm.tabs()[index]);
            this.bindText(label, () => vm.tabs()[index]?.caption ?? '');
            this.bindClick(button, () => vm.activateTab(index));
            const sprite = button.node.getComponent(Sprite);
            const active = computed(() => {
                const tab = vm.tabs()[index];
                return tab?.kind === 'stage' && tab.stageId === vm.selectedStageId();
            });
            if (sprite) this.bindColor(sprite, () => (active() ? ACTIVE_TAB_TINT : IDLE_TAB_TINT));
            this.bindColor(label, () => (active() ? ACTIVE_TAB_TEXT : IDLE_TAB_TEXT));
            effect(() => {
                const scale = active() ? 1.06 : 0.98;
                button.node.setScale(scale, scale, 1);
            }, session.scope);
        });

        // 数据驱动红点：完全由 TbShopItems 中是否存在可领免费商品决定，零硬编码商品 ID
        redDots.bindSignal(
            LobbyRedDots.shopFree,
            computed(() => account.hasClaimableFreeGoods(shopTable)),
            session.scope,
        );
        redDots.bindNode(LobbyRedDots.shopFree, this.nodeShopRed, session.scope);

        // 准备分包期间窗口尚未挂载，重复点击不能再开一层商店或额外预留局号。
        let navigating = false;
        const bindNavigation = (button: Button, open: () => Promise<void>) => {
            this.bindPress(button);
            this.bindClick(button, () => {
                if (navigating) return;
                navigating = true;
                void open()
                    .catch((error: unknown) => {
                        console.error('[Lobby] Navigation failed', error);
                        if (!session.scope.disposed) toasts.show('页面打开失败，请重试');
                    })
                    .finally(() => {
                        navigating = false;
                    });
            });
        };
        bindNavigation(this.btnShop, async () => {
            const result = await ui.open(LobbyShopPopupKey, undefined, { owner: session.scope });
            if (result.status === 'failed' && !session.scope.disposed) toasts.show('商店加载失败，请重试');
        });

        bindNavigation(this.btnPlay, async () => {
            let stage: BattleStageParams;
            try {
                stage = vm.startBattle();
            } catch (error) {
                console.error('[Lobby] Cannot reserve battle', error);
                toasts.show('暂时无法分配局号，请检查存档后重试');
                return;
            }
            const result = await ui.open(BattleStagePageKey, stage, { owner: session.scope });
            if (session.scope.disposed) return;
            if (result.status === 'completed' && result.value.settlement === 'credited') {
                toasts.show(`果园丰收 ${result.value.harvestedFruit} 颗果实，获得 +${result.value.earnedGold} 金币！`);
            } else if (result.status === 'failed') {
                toasts.show('果园加载失败，请重试');
            }
        });
    }
}

/** 大厅页面的注册声明，加载大厅分包商品表以驱动红点并允许关闭后复用界面实例。 */
export const HomePage = definePage({
    key: LobbyHomePageKey,
    prefab: LobbyAssets.homePrefab,
    component: LobbyHomePage,
    tests: [
        'tests/starter-slices.test.ts',
        'tests/slice-reactivity.test.ts',
        'tests/sample-game.test.ts',
        'tools/forge/preview-smoke.mjs',
    ],
    cache: 'keepOne',
    tables: { shopTable: [LobbyAssets.shopItemsTable, TbShopItems], stages: [LobbyAssets.stages, StageCatalog] },
    prepare({ account, ui, redDots, toasts }: LobbyViewContext, _params, tables) {
        return { account, ui, redDots, toasts, ...tables };
    },
});
