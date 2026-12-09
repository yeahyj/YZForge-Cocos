import type { ReadonlySignal } from '@forge/contracts';
import { ForgeError, computed } from '@forge/core';
import type { BattleStageParams, BattleStageResult, SettleBattle } from '@code/shared/contracts/battle-contract';
import type { Crop, TbCrops } from '@code/shared/contracts/cfg/schema';
import { OrchardSimSession } from '../domain/OrchardSimSession';

/** 把一场果园模拟转换为关卡标题、生长进度、按钮状态和可持久化的结算结果。 */
export class BattleStageViewModel {
    private readonly sim: OrchardSimSession;
    private elapsedMs = 0;
    private settled?: BattleStageResult;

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
    /** 果篮与预计收益汇总文案。 */
    readonly basketText: ReadonlySignal<string>;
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
        this.canHarvest = this.sim.ripe;
        this.progressRatio = this.sim.growthProgress;
        this.statusText = computed(() =>
            this.sim.ripe()
                ? `第 ${this.sim.currentRound()} 轮：${crop.name}已成熟，点击采摘！`
                : `第 ${this.sim.currentRound()} 轮：${crop.name}沐浴阳光生长中…`,
        );
        this.progressCaption = computed(() => {
            if (this.sim.ripe()) return `已成熟！可采摘 +${crop.yieldCount} 颗${crop.name}`;
            const pct = Math.round(this.sim.growthProgress() * 100);
            return `生长进度 ${pct}%`;
        });
        this.basketCountText = computed(() => `${this.sim.harvestedFruit()} 颗`);
        this.estimatedGoldText = computed(() => `+${this.sim.harvestedFruit() * this.sim.goldPerFruit}`);
        this.basketText = computed(() => {
            const count = this.sim.harvestedFruit();
            return `果篮: ${count} 颗  (预计结算 +${count * this.sim.goldPerFruit} 金币)`;
        });
        this.harvestButtonCaption = computed(() =>
            this.sim.ripe() ? `采摘${crop.name} (+${crop.yieldCount})` : `${crop.name}生长中…`,
        );
    }

    /** 传入本场累计的前台毫秒数，ViewModel 会算出本次需要推进的时间。 */
    advanceTo(elapsedMs: number): void {
        this.sim.advance(elapsedMs - this.elapsedMs);
        this.elapsedMs = elapsedMs;
    }

    /** 尝试采摘一轮，返回是否成功。 */
    harvest(): boolean {
        return this.sim.harvest();
    }

    /** 提交本场奖励并缓存结果。重复点击复用同一结果，存档抛错时可原局重试。 */
    settle(): BattleStageResult {
        if (this.settled) return this.settled;
        const harvestedFruit = this.sim.harvestedFruit();
        const result = {
            runId: this.stage.runId,
            harvestedFruit,
            earnedGold: harvestedFruit * this.sim.goldPerFruit,
        };
        this.settled = { ...result, settlement: this.settleBattle(result) };
        return this.settled;
    }
}
