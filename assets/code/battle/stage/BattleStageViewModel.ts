import type { ReadonlySignal } from '@forge/contracts';
import { ForgeError, batch, computed, signal } from '@forge/core';
import type {
    BattleReward,
    BattleStageParams,
    BattleStageResult,
    SettleBattle,
} from '@code/shared/contracts/battle-contract';
import type { Crop, TbCrops } from '@code/shared/contracts/cfg/schema';
import { OrchardSimSession } from '../domain/OrchardSimSession.ts';

/** 把一场果园模拟转换为关卡标题、生长进度、按钮状态和可持久化的结算结果。 */
export class BattleStageViewModel {
    private readonly sim: OrchardSimSession;
    private elapsedMs = 0;
    private readonly submitted = signal<BattleReward | null>(null);
    // 外层事务回滚时，结算凭据和本地成功缓存须一起撤销。
    private readonly settled = signal<BattleStageResult | null>(null);

    /** 本场按 stageId 解析到的作物配置。 */
    readonly crop: Crop;
    /** 关卡标题（如「第 1 关 · 阳光青梅园」）。 */
    readonly stageTitle: string;
    /** 作物风味副标题。 */
    readonly stageSubtitle: string;
    /** 成熟状态与轮次提示。 */
    readonly statusText: ReadonlySignal<string>;
    /** 生长进度 0~1，可直接驱动进度条。 */
    readonly progressRatio: ReadonlySignal<number>;
    /** 生长进度条上的百分比或成熟文案。 */
    readonly progressCaption: ReadonlySignal<string>;
    /** 果篮纯数字计数。 */
    readonly basketCountText: ReadonlySignal<string>;
    /** 本场预计结算金币纯数字。 */
    readonly estimatedGoldText: ReadonlySignal<string>;
    /** 采摘按钮文字。 */
    readonly harvestButtonCaption: ReadonlySignal<string>;
    /** 当前是否允许采摘。 */
    readonly canHarvest: ReadonlySignal<boolean>;

    /** 传入作物表、关卡与局号，以及钱包提供的结算函数；按 stageId 自动匹配作物，零硬编码。 */
    constructor(
        cropsTable: TbCrops,
        private readonly stage: BattleStageParams,
        private readonly settleBattle: SettleBattle,
    ) {
        const crop = cropsTable.getDataList().find((row) => row.stageId === stage.stageId);
        if (!crop) {
            throw new ForgeError('FORGE_CONFIG_NOT_FOUND', `Missing crop config for stageId=${stage.stageId}`, {
                stageId: stage.stageId,
            });
        }
        this.crop = crop;
        this.stageTitle = `第 ${stage.stageId} 关 · 阳光${crop.name}园`;
        this.stageSubtitle = `${crop.subtitle}  ·  每轮 +${crop.yieldCount} 颗 (${crop.goldPerFruit} 金币/颗)`;
        this.sim = new OrchardSimSession(crop);
        this.canHarvest = computed(() => !this.submitted() && this.sim.ripe());
        this.progressRatio = this.sim.growthProgress;
        this.statusText = computed(() => {
            if (this.submitted()) return '本场收获已锁定，请完成结算';
            return this.sim.ripe()
                ? `第 ${this.sim.currentRound()} 轮：${crop.name}已成熟，点击采摘！`
                : `第 ${this.sim.currentRound()} 轮：${crop.name}沐浴阳光生长中…`;
        });
        this.progressCaption = computed(() => {
            if (this.submitted()) return '本场采摘结束';
            if (this.sim.ripe()) return `已成熟！可采摘 +${crop.yieldCount} 颗${crop.name}`;
            const pct = Math.round(this.sim.growthProgress() * 100);
            return `生长进度 ${pct}%`;
        });
        this.basketCountText = computed(() => `${this.sim.harvestedFruit()} 颗`);
        this.estimatedGoldText = computed(() => `+${this.sim.harvestedFruit() * this.sim.goldPerFruit}`);
        this.harvestButtonCaption = computed(() => {
            if (this.submitted()) return '采摘结束';
            return this.sim.ripe() ? `采摘${crop.name} (+${crop.yieldCount})` : `${crop.name}生长中…`;
        });
    }

    /** 传入本场累计的前台毫秒数，ViewModel 会算出本次需要推进的时间。 */
    advanceTo(elapsedMs: number): void {
        if (this.submitted.peek()) return;
        // 只有时钟接受此次推进才更新基准，并在通知订阅方之前完成更新。
        batch(() => {
            this.sim.advance(elapsedMs - this.elapsedMs);
            this.elapsedMs = elapsedMs;
        });
    }

    /** 尝试采摘一轮，返回是否成功。 */
    harvest(): boolean {
        return !this.submitted.peek() && this.sim.harvest();
    }

    /** 首次提交即锁定本场奖励。存档失败后重试同一笔，成功后直接返回原结果。 */
    settle(): BattleStageResult {
        const cached = this.settled.peek();
        if (cached) return cached;
        let reward = this.submitted.peek();
        if (!reward) {
            const harvestedFruit = this.sim.harvestedFruit();
            reward = Object.freeze({
                runId: this.stage.runId,
                harvestedFruit,
                earnedGold: harvestedFruit * this.sim.goldPerFruit,
            });
            this.submitted.set(reward);
        }
        const result = Object.freeze({ ...reward, settlement: this.settleBattle(reward) });
        this.settled.set(result);
        return result;
    }
}
