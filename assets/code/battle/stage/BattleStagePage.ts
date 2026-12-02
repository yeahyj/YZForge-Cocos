import { _decorator, Button } from 'cc';
import type { ViewSessionHandle } from '@forge/contracts';
import { effect, forgeInvariant } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import type { BattleStageParams, BattleStageResult } from '@code/shared/contracts/battle-contract';
import type { TbCrops } from '@code/shared/contracts/cfg/schema';
import { BattleStagePageBinding } from './BattleStagePageBinding';
import { BattleStageViewModel } from './BattleStageViewModel';

const { ccclass } = _decorator;

export interface BattleStageDeps {
    readonly cropsTable: TbCrops;
    readonly toasts: ToastPort;
}

@ccclass('battle.BattleStagePage')
export class BattleStagePage extends BattleStagePageBinding<BattleStageParams, BattleStageResult> {
    private deps?: BattleStageDeps;
    private vm?: BattleStageViewModel;

    attachDeps(deps: BattleStageDeps): this {
        this.deps = deps;
        return this;
    }

    protected override onBind(session: ViewSessionHandle<BattleStageParams, BattleStageResult>): void {
        forgeInvariant(this.deps !== undefined, 'BATTLE_DEPS_MISSING', 'BattleStagePage requires attached deps');
        const vm = new BattleStageViewModel(this.deps.cropsTable, session.params.stageId);
        this.vm = vm;
        session.scope.onDispose(() => {
            this.vm = undefined;
        });

        effect(() => {
            this.lblStatus.string = vm.statusText();
            this.lblBasket.string = vm.basketText();
            this.btnHarvest.interactable = vm.canHarvest();
        }, session.scope);

        const bindClick = (btn: Button, handler: () => void) => {
            const wrapped = () => {
                if (!session.isInputLocked()) handler();
            };
            btn.node.on(Button.EventType.CLICK, wrapped);
            session.scope.onDispose(() => {
                if (btn.node.isValid) btn.node.off(Button.EventType.CLICK, wrapped);
            });
        };

        bindClick(this.btnHarvest, () => {
            if (vm.harvest()) {
                this.deps?.toasts.show('采摘成功！继续生长下一轮');
            }
        });
        bindClick(this.btnSettle, () => {
            void session.finish(vm.buildResult());
        });
    }

    protected override onViewTick(dt: number): void {
        this.vm?.tick(dt);
    }
}
