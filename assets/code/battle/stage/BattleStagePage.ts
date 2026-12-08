import { BattleStagePageKey, BattleAssets } from '@code/shared/contracts/battle-contract';
import { definePage } from '@forge/runtime/cocos-views';
import { _decorator, type Node } from 'cc';
import type { ClockDriver, ViewSessionHandle } from '@forge/contracts';
import { createStopwatch, effect } from '@forge/core';
import type { BattleInstallContext, ToastPort } from '@code/shared/contracts/app-contract';
import type { BattleStageParams, BattleStageResult, SettleBattle } from '@code/shared/contracts/battle-contract';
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
    /** 发布采摘、结算和存档失败提示。 */
    readonly toasts: ToastPort;
}

/** 果园页面组件。把采摘、结算按钮绑定到本场 ViewModel，并在页面有效期内推进模拟。 */
@ccclass('battle.BattleStagePage')
export class BattleStagePage extends BattleStagePageBinding<BattleStageParams, BattleStageResult, BattleStageDeps> {
    private advanceSimulation?: () => void;

    /** 用当前局参数和已加载的配表初始化画面、按钮与计时器。 */
    protected override onBind(
        session: ViewSessionHandle<BattleStageParams, BattleStageResult>,
        deps: BattleStageDeps,
    ): void {
        const { clock, cropsTable, toasts, settleBattle } = deps;
        const vm = new BattleStageViewModel(cropsTable, session.params, settleBattle);
        const elapsed = createStopwatch(clock, session.scope);
        this.advanceSimulation = () => vm.advanceTo(elapsed());
        session.scope.onDispose(() => {
            this.advanceSimulation = undefined;
        });

        effect(() => {
            this.lblStatus.string = vm.statusText();
            this.lblBasket.string = vm.basketText();
            this.btnHarvest.interactable = vm.canHarvest();
        }, session.scope);

        this.bindClick(this.btnHarvest, () => {
            if (vm.harvest()) {
                toasts.show('采摘成功！继续生长下一轮');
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

    /** 页面更新时把前台经过的时间交给模拟。 */
    protected override onViewTick(): void {
        this.advanceSimulation?.();
    }
}

/** 果园页面的注册声明。框架在挂载前加载作物表，再构造本场依赖。 */
export const StagePage = definePage({
    key: BattleStagePageKey,
    prefab: BattleAssets.stagePrefab,
    component: BattleStagePage,
    tests: ['tests/starter-slices.test.ts', 'tools/forge/preview-smoke.mjs'],
    cache: 'none',
    tables: { cropsTable: [BattleAssets.cropsTable, TbCrops] },
    prepare({ clock, toasts, settleBattle }: BattleInstallContext<Node>, _params, tables) {
        return { clock, toasts, settleBattle, ...tables };
    },
});
