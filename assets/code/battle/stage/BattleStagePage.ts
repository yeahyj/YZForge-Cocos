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

export interface BattleStageDeps {
    readonly settleBattle: SettleBattle;
    readonly clock: ClockDriver;
    readonly cropsTable: TbCrops;
    readonly toasts: ToastPort;
}

@ccclass('battle.BattleStagePage')
export class BattleStagePage extends BattleStagePageBinding<BattleStageParams, BattleStageResult, BattleStageDeps> {
    private advanceSimulation?: () => void;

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

    protected override onViewTick(): void {
        this.advanceSimulation?.();
    }
}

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
