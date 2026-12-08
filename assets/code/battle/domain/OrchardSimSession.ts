import type { ReadonlySignal } from '@forge/contracts';
import { computed, signal } from '@forge/core';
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

export interface OrchardPlotView {
    readonly cropId: string;
    readonly cropName: string;
    readonly harvested: number;
}

export interface OrchardSnapshot {
    readonly round: number;
    readonly ripe: boolean;
    readonly plots: readonly OrchardPlotView[];
}

/**
 * Pure Engine-Free Gameplay Simulation (`@forge/kits/simulation`).
 * Zero `'cc'` and zero `@forge/runtime` dependencies — deterministic & snapshot-projected.
 */
export class OrchardSimSession {
    private readonly clock = new DiscreteEventClock<'arrived' | 'ripe'>();
    private readonly lanes = new WaypointGraph([
        { id: 0, x: 0, y: 0, adjacent: [1] },
        { id: 1, x: 1, y: 0, adjacent: [0] },
    ]);
    private readonly queue: number[] = [];
    private readonly crops: readonly Crop[];
    private readonly revisionSig = signal(0);

    private round = 1;
    private pickerStation = 0;
    private activeJob?: { job: number; station: number };
    private ripeOnTree = false;
    private readyToHarvest = false;
    private harvestedCount = 0;

    private readonly projection: RevisionProjection<OrchardSnapshot>;
    readonly harvestedFruit: ReadonlySignal<number>;
    readonly ripe: ReadonlySignal<boolean>;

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
        this.plantNextRound();
    }

    get snapshot(): OrchardSnapshot {
        return this.projection.read(this.revisionSig());
    }

    get goldPerFruit(): number {
        return this.crop.goldPerFruit;
    }

    private plantNextRound(): void {
        this.ripeOnTree = false;
        this.readyToHarvest = false;
        enqueueWork(this.queue, 1, this.round);
        const assigned = assignWork(this.queue, !this.activeJob, (job) => job % 2)!;
        this.activeJob = assigned;
        const path = this.lanes.route(this.pickerStation, assigned.station)!;
        const travelSec = path.reduce(
            (acc, pt, idx) => (idx === 0 ? 0 : acc + Math.hypot(pt.x - path[idx - 1].x, pt.y - path[idx - 1].y)),
            0,
        );
        this.clock.scheduleAt(this.clock.nowUs + Math.round(travelSec * 1_000_000), 'arrived', 0, 'orchard');
        this.clock.scheduleAt(this.clock.nowUs + Math.round(this.crop.growMs * 1_000), 'ripe', 0, 'orchard');
    }

    advance(deltaMs: number): void {
        this.clock.advance(deltaMs / 1000, (evt) => {
            if (evt === 'arrived' && this.activeJob) {
                this.pickerStation = this.activeJob.station;
                completeWork(this.queue, this.activeJob.job);
                this.activeJob = undefined;
            } else if (evt === 'ripe') {
                this.ripeOnTree = true;
            }
            if (this.ripeOnTree && !this.activeJob && !this.readyToHarvest) {
                this.readyToHarvest = true;
                this.revisionSig.update((n) => n + 1);
            }
            return true;
        });
    }

    harvest(): boolean {
        if (!this.readyToHarvest) return false;
        this.harvestedCount += this.crop.yieldCount;
        this.round += 1;
        this.plantNextRound();
        this.revisionSig.update((n) => n + 1);
        return true;
    }
}
