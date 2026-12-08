import { forgeInvariant as invariant } from '@forge/core';

interface Scheduled<T> {
    readonly id: number;
    atUs: number;
    readonly group?: string;
    readonly priority: number;
    readonly value: T;
}

/** 每局独立的逻辑时钟。整数微秒调度、稳定同刻排序，不读取真实时间或引擎时间。 */
export class DiscreteEventClock<T> {
    private timeUs = 0;
    private fractionUs = 0;
    private nextId = 0;
    private advancing = false;
    private queue: Scheduled<T>[] = [];
    private readonly paused = new Map<string, { since: number; events: Scheduled<T>[] }>();
    private readonly offsets = new Map<string, number>();
    private count = 0;

    nowFor(group: string): number {
        return (this.paused.get(group)?.since ?? this.timeUs) - (this.offsets.get(group) ?? 0);
    }

    setPaused(group: string, paused: boolean): void {
        const current = this.paused.get(group);
        if (paused && !current) {
            const held = { since: this.timeUs, events: this.queue.filter((event) => event.group === group) };
            for (const event of held.events) event.atUs -= this.timeUs;
            this.queue = this.queue.filter((event) => event.group !== group);
            this.paused.set(group, held);
        } else if (!paused && current) {
            this.paused.delete(group);
            this.offsets.set(group, (this.offsets.get(group) ?? 0) + this.timeUs - current.since);
            for (const event of current.events) {
                event.atUs += this.timeUs;
                this.insert(event);
            }
        }
    }

    // Earliest event is at the tail. Firing it does not shift the rest of the queue.
    private insert(event: Scheduled<T>): void {
        let low = 0,
            high = this.queue.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            const other = this.queue[mid];
            const order = other.atUs - event.atUs || other.priority - event.priority || other.id - event.id;
            if (order > 0) low = mid + 1;
            else high = mid;
        }
        this.queue.splice(low, 0, event);
    }

    get nowUs(): number {
        return this.timeUs;
    }

    get pending(): number {
        return this.count;
    }

    scheduleAt(atUs: number, value: T, priority = 0, group?: string): number {
        invariant(
            Number.isSafeInteger(atUs) && atUs >= this.timeUs && Number.isSafeInteger(priority),
            'FORGE_SIMULATION_SCHEDULE',
            '调度时间必须是当前或未来的安全整数微秒',
        );
        const item = { id: ++this.nextId, atUs, priority, value, group };
        const held = group === undefined ? undefined : this.paused.get(group);
        if (held) {
            item.atUs -= this.timeUs;
            held.events.push(item);
        } else this.insert(item);
        this.count++;
        return item.id;
    }

    cancel(id: number): boolean {
        const remove = (queue: Scheduled<T>[]) => {
            const index = queue.findIndex((event) => event.id === id);
            if (index < 0) return false;
            queue.splice(index, 1);
            this.count--;
            return true;
        };
        if (remove(this.queue)) return true;
        for (const held of this.paused.values()) if (remove(held.events)) return true;
        return false;
    }

    clear(): void {
        this.queue.length = this.count = 0;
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
        this.fractionUs = Math.max(0, exact - whole);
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
                if (this.queue[this.queue.length - 1].atUs > end) break;
                invariant(++processed <= 100_000, 'FORGE_SIMULATION_LOOP', '同次推进中的调度次数异常');
                const event = this.queue.pop()!;
                this.count--;
                this.timeUs = event.atUs;
                if (!consume(event.value)) {
                    this.fractionUs = 0;
                    return;
                }
            }
            this.timeUs = end;
        } finally {
            this.advancing = false;
        }
    }
}
