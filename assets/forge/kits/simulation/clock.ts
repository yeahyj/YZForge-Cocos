import { forgeInvariant as invariant } from '@forge/core';

/** 离散时钟中等待执行的事件，按绝对微秒、优先级和登记顺序排序。 */
interface Scheduled<T> {
    /** 用于取消本事件的编号。 */
    readonly id: number;
    /** 活动时为到期微秒，分组暂停时保存剩余微秒。 */
    atUs: number;
    /** 可以单独暂停的事件分组。 */
    readonly group?: string;
    /** 同一时刻优先执行较小数值的事件。 */
    readonly priority: number;
    /** 到期时交给消费函数的数据。 */
    readonly value: T;
}

/** 每局独立的事件时钟。调度使用整数微秒。从引擎传入帧间隔可用接受秒数的 advance。 */
export class DiscreteEventClock<T> {
    private timeUs = 0;
    private fractionUs = 0;
    private nextId = 0;
    private advancing = false;
    private queue: Scheduled<T>[] = [];
    private readonly paused = new Map<string, { since: number; events: Scheduled<T>[] }>();
    private readonly offsets = new Map<string, number>();
    private count = 0;

    /** 返回指定分组已流逝的逻辑微秒数，扣除分组暂停时间。 */
    nowFor(group: string): number {
        return (this.paused.get(group)?.since ?? this.timeUs) - (this.offsets.get(group) ?? 0);
    }

    /** 暂停或恢复一组事件，恢复后按暂停前剩余时间继续。 */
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

    /** 当前全局逻辑时间，单位微秒。 */
    get nowUs(): number {
        return this.timeUs;
    }

    /** 已登记且尚未消费的事件数。 */
    get pending(): number {
        return this.count;
    }

    /** 按全局绝对微秒时刻登记事件，返回可取消的编号。同一时刻优先级数值小者先执行，再按登记顺序。 */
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

    /** 按编号取消事件，返回是否找到。 */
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

    /** 清空活动队列并将 pending 归零。当前实现会保留暂停分组的事件，恢复该组后旧事件仍会触发，计数也可能变成负数。 */
    clear(): void {
        this.queue.length = this.count = 0;
    }

    /** 推进指定秒数并依次交给 consume。回调返回 false 时停在事件时刻，丢弃本帧剩余时间。 */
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

    /** 按明确的非负整数微秒推进。适合固定步回放，回调返回 false 时提前停止。 */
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
