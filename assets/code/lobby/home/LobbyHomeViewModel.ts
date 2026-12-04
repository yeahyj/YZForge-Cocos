import type { ReadonlySignal } from '@forge/contracts';
import { computed } from '@forge/core';
import type { BattleStageParams, BattleStageResult } from '@code/shared/contracts/battle-contract';
import type { AccountStore } from '../account/AccountStore';

/**
 * Pure TypeScript ViewModel for `LobbyHomePage`.
 * Zero `'cc'` and zero `@forge/runtime` dependencies — directly testable in Node.js.
 */
export class LobbyHomeViewModel {
    readonly walletSummary: ReadonlySignal<string>;

    constructor(private readonly account: AccountStore) {
        this.walletSummary = computed(() => `金币: ${this.account.gold()}   钻石: ${this.account.diamonds()}`);
    }

    startBattle(stageId: number): BattleStageParams {
        return { stageId, runId: this.account.reserveActionId() };
    }

    applyBattleResult(result: BattleStageResult | undefined): string | null {
        if (!result || result.earnedGold <= 0) return null;
        const committed = this.account.settleBattleReward(result.runId, result.earnedGold);
        return committed ? `果园丰收 ${result.harvestedFruit} 颗果实，获得 +${result.earnedGold} 金币！` : null;
    }
}
