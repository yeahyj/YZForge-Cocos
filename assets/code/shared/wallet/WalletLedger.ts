import type { PersistKey, ReadonlySignal, ReceiptDeliveryEvidence } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant } from '@forge/core';
import type { BattleReward, BattleSettlement } from '@code/shared/contracts/battle-contract';

export interface WalletLedgerState {
    readonly gold: number;
    readonly diamonds: number;
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function validWalletState(raw: unknown): raw is WalletLedgerState {
    if (!raw || typeof raw !== 'object') return false;
    const rec = raw as Record<string, unknown>;
    return isNonNegInt(rec.gold) && isNonNegInt(rec.diamonds);
}

const ActionSequenceKey: PersistKey<number> = {
    id: 'account.action_sequence',
    version: 1,
    defaultValue: () => 0,
    validate: isNonNegInt,
};

const pendingBattles: PersistKey<readonly BattleReward[]> = {
    id: 'battle.pending-rewards',
    version: 1,
    defaultValue: () => [],
    validate: (rows): rows is readonly BattleReward[] =>
        Array.isArray(rows) &&
        rows.every(
            (row) =>
                row != null && isNonNegInt(row.runId) && isNonNegInt(row.earnedGold) && isNonNegInt(row.harvestedFruit),
        ),
};

function battleOrder(runId: number, earnedGold: number) {
    forgeInvariant(isNonNegInt(runId) && isNonNegInt(earnedGold), 'BATTLE_REWARD_INVALID', 'Invalid settlement');
    return {
        orderId: `battle:${runId}`,
        channel: 'battle',
        productId: 'stage_clear',
        payload: earnedGold,
        applyState: (state: WalletLedgerState) => ({ ...state, gold: state.gold + earnedGold }),
    };
}

export class WalletLedger {
    readonly receipts;

    readonly gold: ReadonlySignal<number>;
    readonly diamonds: ReadonlySignal<number>;

    constructor(readonly journal: TransactionalPersistStore) {
        this.receipts = this.journal.openLedger<WalletLedgerState>({
            ledgerId: 'account.wallet',
            version: 1,
            initialState: () => ({ gold: 50, diamonds: 0 }),
            validateState: validWalletState,
        });
        this.gold = computed(() => this.receipts.state().gold);
        this.diamonds = computed(() => this.receipts.state().diamonds);
    }

    private readRequired<T>(key: PersistKey<T>): T {
        const result = this.journal.read(key);
        if ('value' in result) return result.value;
        const code = result.status === 'incompatible' ? 'FORGE_STORAGE_INCOMPATIBLE' : 'FORGE_STORAGE_CORRUPT';
        throw new ForgeError(code, key.id);
    }

    reserveActionId(): number {
        return this.journal.transaction(() => {
            const next = this.readRequired(ActionSequenceKey) + 1;
            this.journal.set(ActionSequenceKey, next);
            return next;
        });
    }

    settleBattleReward(runId: number, earnedGold: number): boolean {
        if (earnedGold === 0) return false;
        const outcome = this.journal.commitReceipt(this.receipts, battleOrder(runId, earnedGold));
        return outcome.status === 'committed';
    }

    settleBattle(reward: BattleReward): BattleSettlement {
        if (reward.earnedGold === 0) return 'no-reward';
        return this.journal.transaction(() => {
            const outcome = this.receipts.tryCommitOrder(battleOrder(reward.runId, reward.earnedGold));
            if (outcome.status === 'committed') return 'credited';
            if (outcome.status === 'duplicate') return 'already-credited';
            const pending = this.listPendingBattles();
            const prior = pending.find((row) => row.runId === reward.runId);
            if (prior) {
                forgeInvariant(
                    prior.earnedGold === reward.earnedGold && prior.harvestedFruit === reward.harvestedFruit,
                    'FORGE_RECEIPT_CONFLICT',
                    'Conflicting reward for pending battle',
                );
            } else this.journal.set(pendingBattles, [...pending, { ...reward }]);
            return 'pending-recovery';
        });
    }

    listPendingBattles(): readonly BattleReward[] {
        return this.readRequired(pendingBattles);
    }

    reconcileBattleReward(evidence: ReceiptDeliveryEvidence): BattleSettlement {
        return this.journal.transaction(() => {
            const pending = this.listPendingBattles();
            const reward = pending.find((row) => 'battle:' + row.runId === evidence.orderId);
            if (!reward) {
                const receipt = this.receipts.getReceipt(evidence.orderId);
                forgeInvariant(
                    evidence.ledgerId === this.receipts.ledgerId &&
                        (evidence.delivery === 'already-granted' || evidence.delivery === 'not-granted') &&
                        receipt?.channel === 'battle' &&
                        receipt.productId === 'stage_clear' &&
                        receipt.status === 'committed',
                    'FORGE_RECEIPT_CONFLICT',
                    'Missing pending battle for delivery evidence',
                );
                return 'already-credited';
            }
            const outcome = this.receipts.reconcileLegacyOrder(battleOrder(reward.runId, reward.earnedGold), evidence);
            const remaining = pending.filter((row) => row.runId !== reward.runId);
            if (remaining.length) this.journal.set(pendingBattles, remaining);
            else this.journal.remove(pendingBattles);
            return outcome.status === 'duplicate' || evidence.delivery === 'already-granted'
                ? 'already-credited'
                : 'credited';
        });
    }
}
