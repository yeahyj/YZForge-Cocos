import type { ReadonlySignal } from '@forge/contracts';
import { computed } from '@forge/core';
import type { BattleStageParams } from '@code/shared/contracts/battle-contract';
import type { AccountStore } from '../account/AccountStore';

/** 大厅的只读展示数据与开局参数生成器。 */
export class LobbyHomeViewModel {
    /** 可直接绑定到文本组件的金币、钻石余额。 */
    readonly walletSummary: ReadonlySignal<string>;

    /** 使用大厅账户作为数据源。 */
    constructor(private readonly account: AccountStore) {
        this.walletSummary = computed(() => `金币: ${this.account.gold()}   钻石: ${this.account.diamonds()}`);
    }

    /** 为指定 stageId 分配新局号，返回可直接交给战斗页面的参数。 */
    startBattle(stageId: number): BattleStageParams {
        return { stageId, runId: this.account.reserveActionId() };
    }
}
