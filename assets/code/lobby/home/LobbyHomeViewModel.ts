import type { ReadonlySignal } from '@forge/contracts';
import { computed } from '@forge/core';
import type { BattleStageResult } from '@code/shared/contracts/battle-contract';
import type { AccountStore } from '../account/AccountStore';

/**
 * Pure TypeScript ViewModel for `LobbyHomePage`.
 * Zero `'cc'` and zero `@forge/runtime` dependencies — directly testable in Node.js.
 */
export class LobbyHomeViewModel {
    readonly walletSummary: ReadonlySignal<string>;
    private runCounter = 0;

    constructor(private readonly account: AccountStore) {
        this.walletSummary = computed(() => `金币: ${this.account.gold()}   钻石: ${this.account.diamonds()}`);
    }

    applyBattleResult(result: BattleStageResult | undefined): string | null {
        if (!result || result.earnedGold <= 0) return null;
        const receiptId = `run-${Date.now()}-${++this.runCounter}`;
        const committed = this.account.settleBattleReward(receiptId, result.earnedGold);
        return committed ? `果园丰收 ${result.harvestedFruit} 颗果实，获得 +${result.earnedGold} 金币！` : null;
    }
}
