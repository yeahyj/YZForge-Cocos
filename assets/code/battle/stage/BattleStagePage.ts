import { _decorator } from 'cc';
import type { ClockDriver, ViewSessionHandle } from '@forge/contracts';
import { createStopwatch, effect, forgeInvariant } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import type { BattleStageParams, BattleStageResult, SettleBattle } from '@code/shared/contracts/battle-contract';
import type { TbCrops } from '@code/shared/contracts/cfg/schema';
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
export class BattleStagePage extends BattleStagePageBinding<BattleStageParams, BattleStageResult> {
    private deps?: BattleStageDeps;
    private advanceSimulation?: () => void;

    attachDeps(deps: BattleStageDeps): this {
        this.deps = deps;
        return this;
    }

    protected override onBind(session: ViewSessionHandle<BattleStageParams, BattleStageResult>): void {
        forgeInvariant(this.deps !== undefined, 'BATTLE_DEPS_MISSING', 'BattleStagePage requires attached deps');
        const { clock, cropsTable, toasts, settleBattle } = this.deps;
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
            void session.finish(vm.settle());
        });
    }

    protected override onViewTick(): void {
        this.advanceSimulation?.();
    }
}
