import type { ReadonlySignal } from '@forge/contracts';
import { computed, signal } from '@forge/core';
import { ORCHARD_STAGES, type BattleStageParams, type OrchardStageEntry } from '@code/shared/contracts/battle-contract';
import type { AccountStore } from '../account/AccountStore';

/** 大厅的只读展示数据、关卡切换状态与开局参数生成器。 */
export class LobbyHomeViewModel {
    private readonly selectedStageSig = signal<number>(ORCHARD_STAGES[0].stageId);

    /** 当前金币展示文字。 */
    readonly goldText: ReadonlySignal<string>;
    /** 当前钻石展示文字。 */
    readonly diamondsText: ReadonlySignal<string>;
    /** 兼容汇总展示的钱包文本。 */
    readonly walletSummary: ReadonlySignal<string>;
    /** 当前选中的关卡号。 */
    readonly selectedStageId: ReadonlySignal<number>;
    /** 当前选中的关卡信息。 */
    readonly selectedStage: ReadonlySignal<OrchardStageEntry>;
    /** 开始按钮上的主操作标题。 */
    readonly playCaption: ReadonlySignal<string>;
    /** 开始按钮下的关卡风味提示。 */
    readonly stageHint: ReadonlySignal<string>;

    /** 使用大厅账户作为数据源。 */
    constructor(private readonly account: AccountStore) {
        this.goldText = computed(() => String(this.account.gold()));
        this.diamondsText = computed(() => String(this.account.diamonds()));
        this.walletSummary = computed(() => `金币: ${this.account.gold()}   钻石: ${this.account.diamonds()}`);
        this.selectedStageId = this.selectedStageSig;
        this.selectedStage = computed(
            () => ORCHARD_STAGES.find((s) => s.stageId === this.selectedStageSig()) ?? ORCHARD_STAGES[0],
        );
        this.playCaption = computed(() => `进入「${this.selectedStage().label}」`);
        this.stageHint = computed(() => `第 ${this.selectedStage().stageId} 关 · ${this.selectedStage().hint}`);
    }

    /** 切换当前选中的果园关卡。 */
    selectStage(stageId: number): void {
        if (ORCHARD_STAGES.some((stage) => stage.stageId === stageId)) {
            this.selectedStageSig.set(stageId);
        }
    }

    /** 为指定或当前选中的 stageId 分配新局号，返回可直接交给战斗页面的参数。 */
    startBattle(stageId = this.selectedStageSig()): BattleStageParams {
        return { stageId, runId: this.account.reserveActionId() };
    }
}
