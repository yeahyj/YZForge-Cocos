import type { PersistKey, ReadonlySignal, ReceiptDeliveryEvidence } from '@forge/contracts';
import { ForgeError, TransactionalPersistStore, computed, forgeInvariant } from '@forge/core';
import type { BattleReward, BattleSettlement } from '@code/shared/contracts/battle-contract';
import { CurrencyId } from '@code/shared/contracts/cfg/schema';

/** 钱包在收据账本中一次提交的两种货币余额。 */
export interface WalletLedgerState {
    /** 玩家当前持有的金币。 */
    readonly gold: number;
    /** 玩家当前持有的钻石。 */
    readonly diamonds: number;
}

/** 返回货币枚举的中文展示名称。 */
export function formatCurrencyName(currency: CurrencyId): string {
    return currency === CurrencyId.DIAMOND ? '钻石' : '金币';
}

/** 从钱包快照中读取指定货币的余额。 */
export function readCurrencyBalance(state: WalletLedgerState, currency: CurrencyId): number {
    return currency === CurrencyId.DIAMOND ? state.diamonds : state.gold;
}

/** 生成发放指定货币后的新钱包快照。 */
export function creditCurrency(state: WalletLedgerState, currency: CurrencyId, amount: number): WalletLedgerState {
    return currency === CurrencyId.DIAMOND
        ? { ...state, diamonds: state.diamonds + amount }
        : { ...state, gold: state.gold + amount };
}

/** 生成扣除指定货币后的新钱包快照；余额不足时返回 null。 */
export function debitCurrency(state: WalletLedgerState, currency: CurrencyId, cost: number): WalletLedgerState | null {
    const balance = readCurrencyBalance(state, currency);
    if (balance < cost) return null;
    return currency === CurrencyId.DIAMOND
        ? { ...state, diamonds: state.diamonds - cost }
        : { ...state, gold: state.gold - cost };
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

/** 大厅与战斗共用的钱包。新战斗先预留局号，结束时调用 settleBattle。只有返回 credited 才提示新增金币。 */
export class WalletLedger {
    /** 钱包的收据账本，用于按订单查询和核对发放历史。 */
    readonly receipts;

    /** 订阅当前金币余额。 */
    readonly gold: ReadonlySignal<number>;
    /** 订阅当前钻石余额。 */
    readonly diamonds: ReadonlySignal<number>;

    /** 在给定存档命名空间打开或复用 account.wallet 账本。 */
    constructor(
        /** 钱包使用的共享事务存储，可用它将收据与关联的资格记录一起提交。 */
        readonly journal: TransactionalPersistStore,
    ) {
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

    /** 持久化递增编号，供新局和新订单使用。编号存档损坏时抛错。 */
    reserveActionId(): number {
        return this.journal.transaction(() => {
            const next = this.readRequired(ActionSequenceKey) + 1;
            this.journal.set(ActionSequenceKey, next);
            return next;
        });
    }

    /** 按局号发放非零奖励，重复发放返回 false。旧归档存在歧义时抛错。 */
    settleBattleReward(runId: number, earnedGold: number): boolean {
        if (earnedGold === 0) return false;
        const outcome = this.journal.commitReceipt(this.receipts, battleOrder(runId, earnedGold));
        return outcome.status === 'committed';
    }

    /** 按原局号提交奖励，有歧义时保存原始数量并返回 pending-recovery。 */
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

    /** 列出已留档待核对的原局奖励，可在重启后调用。 */
    listPendingBattles(): readonly BattleReward[] {
        return this.readRequired(pendingBattles);
    }

    /** 传入标明账本、订单和独立到账结果的凭据，原子更新收据、余额和待核对列表。 */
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
