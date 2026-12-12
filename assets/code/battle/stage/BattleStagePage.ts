import {
    BattleAssets,
    BattleStagePageKey,
    resolveRipeTreeAsset,
    type BattleStageParams,
    type BattleStageResult,
    type SettleBattle,
} from '@code/shared/contracts/battle-contract';
import { assignScopedSpriteFrame, watchCocosViewport } from '@forge/runtime/cocos-bridge';
import { definePage } from '@forge/runtime/cocos-views';
import { _decorator, isValid, view, type Node, type SpriteFrame, UIOpacity } from 'cc';
import type { AssetCacheContract, ClockDriver, ViewSessionHandle } from '@forge/contracts';
import { createStopwatch, effect } from '@forge/core';
import type { BattleInstallContext, ToastPort } from '@code/shared/contracts/app-contract';
import { TbCrops } from '@code/shared/contracts/cfg/schema';
import { BattleStagePageBinding } from './BattleStagePageBinding';
import { BattleStageViewModel } from './BattleStageViewModel';

const { ccclass } = _decorator;

/** 每次打开果园前准备的数据，由分包的 prepare 注入视图。 */
export interface BattleStageDeps {
    /** 按本场原始奖励结算，返回实际到账状态。 */
    readonly settleBattle: SettleBattle;
    /** 提供前台计时，驱动作物生长。 */
    readonly clock: ClockDriver;
    /** 本次页面使用的作物配置表。 */
    readonly cropsTable: TbCrops;
    /** 按当前作物 spriteKey 加载生长/成熟果树贴图并随页面释放。 */
    readonly assets: AssetCacheContract;
    /** 发布采摘、结算和存档失败提示。 */
    readonly toasts: ToastPort;
}

/** 果园页面组件。展示果树生长、成熟高光、进度条与采摘结算反馈。 */
@ccclass('battle.BattleStagePage')
export class BattleStagePage extends BattleStagePageBinding<BattleStageParams, BattleStageResult, BattleStageDeps> {
    private advanceSimulation?: () => void;
    private glowOpacity: UIOpacity | null = null;
    private isRipeNow = false;
    private animTime = 0;
    private harvestBounce = 0;

    /** 用当前局参数和已加载的作物表初始化果树贴图、进度条、按钮与计时器。 */
    protected override onBind(
        session: ViewSessionHandle<BattleStageParams, BattleStageResult>,
        deps: BattleStageDeps,
    ): void {
        const { clock, cropsTable, assets, toasts, settleBattle } = deps;
        const vm = new BattleStageViewModel(cropsTable, session.params, settleBattle);
        const elapsed = createStopwatch(clock, session.scope);
        this.animTime = 0;
        this.harvestBounce = 0;
        this.isRipeNow = false;

        this.lblStageTitle.string = vm.stageTitle;
        this.lblStageSub.string = vm.stageSubtitle;

        const applyViewportLayout = () => {
            const vis = view.getVisibleSize();
            const wide = vis.width >= 1140;
            if (wide) {
                const half = vis.width * 0.5;
                this.nodeStagePill.setPosition(-half + 306, 0, 0);
                this.nodeStagePill.setScale(1, 1, 1);
                this.nodeCounters.setPosition(half - 298, 0, 0);
                this.nodeCounters.setScale(1, 1, 1);
                this.nodeStatusDock.setPosition(0, 326, 0);
                this.nodeStatusDock.setScale(1, 1, 1);
            } else {
                const topScale = Math.min(1, (vis.width - 24) / 560);
                this.nodeStagePill.setPosition(0, 4, 0);
                this.nodeStagePill.setScale(topScale, topScale, 1);
                this.nodeCounters.setPosition(0, -84 * topScale, 0);
                this.nodeCounters.setScale(topScale, topScale, 1);
                this.nodeStatusDock.setPosition(0, 248, 0);
                this.nodeStatusDock.setScale(topScale, topScale, 1);
            }
            const dockScale = Math.min(1, (vis.width - 24) / 740);
            this.nodeBottomDock.setScale(dockScale, dockScale, 1);
        };
        applyViewportLayout();
        watchCocosViewport(session.scope, applyViewportLayout, this.node, false);

        const { visualScope } = session;
        // 子作用域先恢复原图，父作用域随后释放两个可能异步到达的租约。
        const treeDisplay = visualScope.child('tree-display');
        const tree = this.sprTree;
        let growingFrame: SpriteFrame | undefined;
        let ripeFrame: SpriteFrame | undefined;
        const applyTreeFrame = (ripe: boolean) => {
            const frame = ripe ? ripeFrame : growingFrame;
            if (frame && isValid(tree, true) && tree.spriteFrame !== frame) {
                assignScopedSpriteFrame(treeDisplay, tree, frame);
            }
        };
        // 两个形态独立加载，任一贴图慢或失败都不会阻塞另一个形态。
        const loadTreeFrame = async (ripe: boolean) => {
            const key = ripe ? resolveRipeTreeAsset(vm.crop.spriteKey) : BattleAssets.treeGrowing;
            try {
                const lease = assets.acquireSync(key, visualScope) ?? (await assets.acquire(key, visualScope));
                if (visualScope.disposed) return;
                if (ripe) ripeFrame = lease.asset;
                else growingFrame = lease.asset;
                if (ripe === vm.canHarvest()) applyTreeFrame(ripe);
            } catch (error) {
                if (!visualScope.disposed) console.error('[Battle] Failed loading tree sprite', key.id, error);
            }
        };
        void loadTreeFrame(false);
        void loadTreeFrame(true);

        this.advanceSimulation = () => vm.advanceTo(elapsed());
        session.scope.onDispose(() => {
            this.advanceSimulation = undefined;
            this.glowOpacity = null;
            this.isRipeNow = false;
        });

        const harvestOpacity = this.btnHarvest.node.getComponent(UIOpacity);
        this.glowOpacity = this.nodeRipeGlow.getComponent(UIOpacity);

        // 高频进度只触碰进度条，百分比标签、果篮和树形态各自按变化刷新。
        effect(() => {
            this.progressGrowth.progress = vm.progressRatio();
        }, session.scope);
        effect(() => {
            this.lblProgress.string = vm.progressCaption();
        }, session.scope);
        effect(() => {
            this.lblBasket.string = vm.basketCountText();
            this.lblEstGold.string = vm.estimatedGoldText();
        }, session.scope);

        effect(() => {
            const ripe = vm.canHarvest();
            this.isRipeNow = ripe;
            this.lblStatus.string = vm.statusText();
            this.lblHarvest.string = vm.harvestButtonCaption();
            this.btnHarvest.interactable = ripe;
            if (harvestOpacity) harvestOpacity.opacity = ripe ? 255 : 168;
            if (!ripe) {
                if (this.glowOpacity) this.glowOpacity.opacity = 0;
                tree.node.setScale(1, 1, 1);
            }
            applyTreeFrame(ripe);
        }, session.scope);

        this.bindClick(this.btnHarvest, () => {
            if (vm.harvest()) {
                this.harvestBounce = 1;
                toasts.show(`采摘成功！收获 +${vm.crop.yieldCount} 颗${vm.crop.name}`);
            }
        });

        this.bindClick(this.btnSettle, () => {
            let result: BattleStageResult;
            try {
                result = vm.settle();
            } catch (error) {
                console.error('[Battle] Cannot save settlement', error);
                toasts.show('本场奖励暂未保存，请重试结算');
                return;
            }
            if (result.settlement === 'pending-recovery') toasts.show(`第 ${result.runId} 场的奖励到账记录待核对`);
            void session.finish(result);
        });
    }

    /** 页面更新时推进果园模拟，并驱动成熟光晕与采摘弹性缩放动画。 */
    protected override onViewTick(dt: number): void {
        this.advanceSimulation?.();
        this.animTime += dt;

        if (this.isRipeNow) {
            if (this.glowOpacity) this.glowOpacity.opacity = Math.round(165 + 55 * Math.sin(this.animTime * 3.6));
            const glowScale = 1 + 0.05 * Math.sin(this.animTime * 2.8);
            this.nodeRipeGlow.setScale(glowScale, glowScale, 1);
        }

        if (this.harvestBounce > 0) {
            this.harvestBounce = Math.max(0, this.harvestBounce - dt * 3.8);
            const spring = Math.sin(this.harvestBounce * Math.PI);
            this.sprTree.node.setScale(1 + 0.12 * spring, 1 - 0.08 * spring, 1);
        } else if (this.isRipeNow) {
            const breath = 1 + 0.025 * Math.sin(this.animTime * 4.2);
            this.sprTree.node.setScale(breath, breath, 1);
        }
    }
}

/** 果园页面的注册声明。框架在挂载前加载作物表，再构造本场依赖。 */
export const StagePage = definePage({
    key: BattleStagePageKey,
    prefab: BattleAssets.stagePrefab,
    component: BattleStagePage,
    tests: ['tests/starter-slices.test.ts', 'tests/slice-reactivity.test.ts', 'tools/forge/preview-smoke.mjs'],
    cache: 'none',
    tables: { cropsTable: [BattleAssets.cropsTable, TbCrops] },
    prepare({ clock, assets, toasts, settleBattle }: BattleInstallContext<Node>, _params, tables) {
        return { clock, assets, toasts, settleBattle, ...tables };
    },
});
