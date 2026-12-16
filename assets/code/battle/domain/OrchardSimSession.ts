import { batch, computed, forgeInvariant, signal } from '@forge/core';
import { ORCHARD_LANE_MS } from '@code/shared/contracts/battle-contract';
import type { Crop } from '@code/shared/contracts/cfg/schema';

/** 单棵果树每次采摘后重新计时，生长和采摘员移动同时进行。 */
export class OrchardSimSession {
    private readonly elapsedMs = signal(0);
    private readonly roundStartMs = signal(0);
    private readonly rounds = signal(0);
    private readonly durationMs: number;

    readonly currentRound = computed(() => this.rounds() + 1);
    readonly harvestedFruit = computed(() => this.rounds() * this.crop.yieldCount);
    readonly earnedGold = computed(() => this.harvestedFruit() * this.crop.goldPerFruit);
    readonly growthProgress = computed(() => {
        const age = this.elapsedMs() - this.roundStartMs();
        return age >= this.durationMs ? 1 : Math.min(0.99, age / this.durationMs);
    });
    readonly ripe = computed(() => this.growthProgress() === 1);

    constructor(private readonly crop: Crop) {
        this.durationMs = Math.max(ORCHARD_LANE_MS, crop.growMs);
    }

    /** 使用前台累计时间，拒绝回退的时间戳。 */
    advanceTo(elapsedMs: number): void {
        forgeInvariant(
            Number.isFinite(elapsedMs) && elapsedMs >= this.elapsedMs.peek(),
            'FORGE_SIMULATION_DELTA',
            '果园前台时间必须为有限且不递减的毫秒数',
        );
        this.elapsedMs.set(elapsedMs);
    }

    /** 等待采摘的时间不计入下一轮。 */
    harvest(): boolean {
        if (!this.ripe.peek()) return false;
        batch(() => {
            this.roundStartMs.set(this.elapsedMs.peek());
            this.rounds.update((n) => n + 1);
        });
        return true;
    }
}
