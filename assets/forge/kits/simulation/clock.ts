import { forgeInvariant as invariant } from '@forge/core';

interface Scheduled<T> {
    readonly id: number;
    atUs: number;
    readonly group?: string;
    readonly priority: number;
    readonly value: T;
}

/** 每局独立的逻辑时钟。整数微秒调度、稳定同刻排序，不读取真实时间或引擎时间。 */
export class SimulationClock<T> {
    private timeUs = 0;
    private fractionUs = 0;
    private nextId = 0;
    private advancing = false;
    private readonly queue: Scheduled<T>[] = [];
    private readonly paused = new Set<string>();
    private readonly offsets = new Map<string, number>();

    nowFor(group: string): number {
        return this.timeUs - (this.offsets.get(group) ?? 0);
    }
    setPaused(group: string, paused: boolean): void {
        if (paused) this.paused.add(group);
        else this.paused.delete(group);
    }
    private moveTime(to: number): void {
        const delta = to - this.timeUs;
        if (delta && this.paused.size) {
            for (const group of this.paused) this.offsets.set(group, (this.offsets.get(group) ?? 0) + delta);
            for (const event of this.queue) if (event.group && this.paused.has(event.group)) event.atUs += delta;
            this.queue.sort((a, b) => a.atUs - b.atUs || a.priority - b.priority || a.id - b.id);
        }
        this.timeUs = to;
    }

    get nowUs(): number {
        return this.timeUs;
    }

    get pending(): number {
        return this.queue.length;
    }

    scheduleAt(atUs: number, value: T, priority = 0, group?: string): number {
        invariant(
            Number.isSafeInteger(atUs) && atUs >= this.timeUs && Number.isSafeInteger(priority),
            'FORGE_SIMULATION_SCHEDULE',
            '调度时间必须是当前或未来的安全整数微秒',
        );
        const item = { id: ++this.nextId, atUs, priority, value, group };
        // 按时间、优先级与插入顺序稳定出队。
        let low = 0;
        let high = this.queue.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            const other = this.queue[mid];
            if (other.atUs < atUs || (other.atUs === atUs && other.priority <= priority)) low = mid + 1;
            else high = mid;
        }
        this.queue.splice(low, 0, item);
        return item.id;
    }

    cancel(id: number): boolean {
        const index = this.queue.findIndex((event) => event.id === id);
        if (index < 0) return false;
        this.queue.splice(index, 1);
        return true;
    }

    clear(): void {
        this.queue.length = 0;
        this.paused.clear();
        this.fractionUs = 0;
    }

    /** consume 返回 false 表示在事件时刻停止，例如暂停/结束；不把剩余帧时间带到恢复后。 */
    advance(seconds: number, consume: (value: T) => boolean): void {
        invariant(
            Number.isFinite(seconds) && seconds >= 0 && !this.advancing,
            'FORGE_SIMULATION_DELTA',
            '时间增量必须非负且不可重入',
        );
        const exact = seconds * 1_000_000 + this.fractionUs;
        const whole = Math.floor(exact + 1e-7);
        invariant(Number.isSafeInteger(this.timeUs + whole), 'FORGE_SIMULATION_OVERFLOW', '逻辑时间超出安全范围');
        this.fractionUs = exact - whole;
        this.step(whole, consume);
    }

    /** Advance one explicit integer step. Simulations may replay fixed ticks without floating-point accumulation. */
    step(deltaUs: number, consume: (value: T) => boolean): void {
        invariant(
            Number.isSafeInteger(deltaUs) && deltaUs >= 0 && !this.advancing,
            'FORGE_SIMULATION_DELTA',
            'Expected a nonnegative, non-reentrant microsecond step',
        );
        const end = this.timeUs + deltaUs;
        invariant(
            Number.isSafeInteger(end),
            'FORGE_SIMULATION_OVERFLOW',
            'Simulation time exceeds the safe integer range',
        );
        this.advancing = true;
        try {
            let processed = 0;
            while (this.queue.length) {
                const index = this.paused.size ? this.queue.findIndex((e) => !e.group || !this.paused.has(e.group)) : 0;
                if (index < 0 || this.queue[index].atUs > end) break;
                invariant(++processed <= 100_000, 'FORGE_SIMULATION_LOOP', '同次推进中的调度次数异常');
                const event = this.queue.splice(index, 1)[0];
                this.moveTime(event.atUs);
                if (!consume(event.value)) {
                    this.fractionUs = 0;
                    return;
                }
            }
            this.moveTime(end);
        } finally {
            this.advancing = false;
        }
    }
}
