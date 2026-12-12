import type { ReadonlySignal } from '@forge/contracts';
import { batch, computed, signal } from '@forge/core';
import {
    RevisionProjection,
    DiscreteEventClock,
    WaypointGraph,
    assignWork,
    completeWork,
    enqueueWork,
    projectSlice,
} from '@forge/kits/simulation';
import type { Crop } from '@code/shared/contracts/cfg/schema';
import { ORCHARD_LANE_MS } from '@code/shared/contracts/battle-contract';

/** 供界面读取的一块果园地块快照。 */
export interface OrchardPlotView {
    /** 对应作物表的数字主键。 */
    readonly cropId: number;
    /** 显示在界面上的作物名。 */
    readonly cropName: string;
    /** 本场在该地块已收获的果实总数。 */
    readonly harvested: number;
}

/** 果园在同一模拟时刻的只读画面数据。 */
export interface OrchardSnapshot {
    /** 当前种植轮次，从 1 开始。 */
    readonly round: number;
    /** 作物成熟且采摘者已经到达时为 true。 */
    readonly ripe: boolean;
    /** 各地块的作物及累计收获量。 */
    readonly plots: readonly OrchardPlotView[];
}

/** 在纯 TypeScript 中模拟果树成熟与采摘者移动。每场创建一个实例，向 advance 传入游戏经过的毫秒数，用 harvest 尝试采摘。 */
export class OrchardSimSession {
    private readonly clock = new DiscreteEventClock<'arrived' | 'ripe'>();
    private static readonly lanes = new WaypointGraph([
        { id: 0, x: 0, y: 0, adjacent: [1] },
        { id: 1, x: 1, y: 0, adjacent: [0] },
    ]);
    private readonly queue: number[] = [];
    private readonly crops: readonly Crop[];
    private readonly revisionSig = signal(0);
    private readonly progressSig = signal(0);

    private round = 1;
    private pickerStation = 0;
    private activeJob?: { job: number; station: number };
    private ripeOnTree = false;
    private readyToHarvest = false;
    private harvestedCount = 0;
    private roundStartUs = 0;
    private roundDurationUs = 1;

    private readonly projection: RevisionProjection<OrchardSnapshot>;
    /** 读取本场累计收获的果实数，可在 effect 中订阅。 */
    readonly harvestedFruit: ReadonlySignal<number>;
    /** 读取当前是否可采摘，可直接驱动采摘按钮与果树形态切换。 */
    readonly ripe: ReadonlySignal<boolean>;
    /** 读取当前轮次的生长进度（0~1），可用于驱动进度条。 */
    readonly growthProgress: ReadonlySignal<number>;
    /** 读取当前种植轮次（从 1 开始）。 */
    readonly currentRound: ReadonlySignal<number>;

    /** 传入一行作物配置，开始种植第一轮。 */
    constructor(private readonly crop: Crop) {
        this.crops = [crop];
        this.projection = new RevisionProjection<OrchardSnapshot>((prev) => ({
            round: this.round,
            ripe: this.readyToHarvest,
            plots: projectSlice(prev?.plots, this.crops, (row, prevEntry) =>
                prevEntry?.cropId === row.id && prevEntry.harvested === this.harvestedCount
                    ? prevEntry
                    : Object.freeze({
                          cropId: row.id,
                          cropName: row.name,
                          harvested: this.harvestedCount,
                      }),
            ),
        }));
        this.harvestedFruit = computed(() => this.snapshot.plots[0].harvested);
        this.ripe = computed(() => this.snapshot.ripe);
        this.currentRound = computed(() => this.snapshot.round);
        this.growthProgress = this.progressSig;
        this.plantNextRound();
    }

    /** 取得当前轮次和地块快照。同一修订可重复读取。 */
    get snapshot(): OrchardSnapshot {
        return this.projection.read(this.revisionSig());
    }

    /** 结算时每颗果实兑换的金币，取自作物配置。 */
    get goldPerFruit(): number {
        return this.crop.goldPerFruit;
    }

    /** 单次采摘可收获的果实数，取自作物配置。 */
    get yieldCount(): number {
        return this.crop.yieldCount;
    }

    private plantNextRound(): void {
        this.ripeOnTree = false;
        this.readyToHarvest = false;
        enqueueWork(this.queue, 1, this.round);
        const assigned = assignWork(this.queue, !this.activeJob, (job) => job % 2)!;
        this.activeJob = assigned;
        const path = OrchardSimSession.lanes.route(this.pickerStation, assigned.station)!;
        const distance = path.reduce(
            (acc, pt, idx) => (idx === 0 ? 0 : acc + Math.hypot(pt.x - path[idx - 1].x, pt.y - path[idx - 1].y)),
            0,
        );
        const travelUs = Math.round(distance * ORCHARD_LANE_MS * 1_000);
        const growUs = Math.round(this.crop.growMs * 1_000);
        this.roundStartUs = this.clock.nowUs;
        this.roundDurationUs = Math.max(1, travelUs, growUs);
        this.clock.scheduleAt(this.clock.nowUs + travelUs, 'arrived', 0, 'orchard');
        this.clock.scheduleAt(this.clock.nowUs + growUs, 'ripe', 0, 'orchard');
    }

    private readonly consume = (event: 'arrived' | 'ripe'): boolean => {
        if (event === 'arrived' && this.activeJob) {
            this.pickerStation = this.activeJob.station;
            completeWork(this.queue, this.activeJob.job);
            this.activeJob = undefined;
        } else if (event === 'ripe') {
            this.ripeOnTree = true;
        }
        return true;
    };

    // 离开时钟回调后再通知界面，保证进度、可采摘状态与果篮来自同一轮。
    private publishRound(): void {
        batch(() => {
            this.progressSig.set(this.readyToHarvest ? 1 : 0);
            this.revisionSig.update((n) => n + 1);
        });
    }

    /** 推进 deltaMs 毫秒。成熟后等待玩家采摘，不把等待时间计入下一轮。 */
    advance(deltaMs: number): void {
        this.clock.advance(deltaMs / 1000, this.consume);
        if (this.readyToHarvest) return;
        if (this.ripeOnTree && !this.activeJob) {
            this.readyToHarvest = true;
            this.publishRound();
        } else {
            this.progressSig.set(Math.min(0.99, (this.clock.nowUs - this.roundStartUs) / this.roundDurationUs));
        }
    }

    /** 可采摘时累计产量、开启下一轮并返回 true。未成熟时返回 false。 */
    harvest(): boolean {
        if (!this.readyToHarvest) return false;
        this.harvestedCount += this.crop.yieldCount;
        this.round += 1;
        this.plantNextRound();
        this.publishRound();
        return true;
    }
}
