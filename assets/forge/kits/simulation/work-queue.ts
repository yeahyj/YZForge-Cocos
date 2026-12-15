import { forgeInvariant } from '../../core/errors.ts';

/** 将任务加入队尾，队满时返回 false，成功入队返回 true。 */
export function enqueueWork<T>(queue: T[], capacity: number, job: T): boolean {
    forgeInvariant(
        Number.isSafeInteger(capacity) && capacity > 0,
        'FORGE_QUEUE_CAPACITY',
        'Expected positive queue capacity',
    );
    if (queue.length >= capacity) return false;
    queue.push(job);
    return true;
}
/** 工人可用且队首任务找到工位时返回任务与工位。任务仍保留在队首，等待完成确认。 */
export function assignWork<T, S>(
    queue: readonly T[],
    available: boolean,
    stationFor: (job: T) => S | undefined,
): { job: T; station: S } | undefined {
    if (!available || !queue.length) return undefined;
    const job = queue[0],
        station = stationFor(job);
    return station === undefined ? undefined : { job, station };
}
/** 确认指定任务正是队首后将其移除。传入其他任务会抛错。 */
export function completeWork<T>(queue: T[], job: T): void {
    forgeInvariant(
        queue.length > 0 && Object.is(queue[0], job),
        'FORGE_QUEUE_HEAD',
        'Work may only finish at the head of its queue',
    );
    queue.shift();
}

/** 模拟时钟和寻路共享的小顶堆。元素保存自身下标，撤销或降低优先级数值时无需扫描队列。 */
export class IndexedMinHeap<T extends { heapIndex: number }> {
    private readonly items: T[] = [];

    constructor(private readonly compare: (left: T, right: T) => number) {}

    peek(): T | undefined {
        return this.items[0];
    }

    clear(): void {
        this.items.length = 0;
    }

    push(item: T): void {
        item.heapIndex = this.items.length;
        this.rise(item);
    }

    /** 元素的排序值减小后向堆顶移动，插入新元素也使用这条路径。 */
    rise(item: T): void {
        let i = item.heapIndex;
        while (i > 0) {
            const parent = (i - 1) >>> 1;
            const entry = this.items[parent];
            if (this.compare(entry, item) <= 0) break;
            this.items[i] = entry;
            entry.heapIndex = i;
            i = parent;
        }
        this.items[i] = item;
        item.heapIndex = i;
    }

    remove(item: T): void {
        const tail = this.items.pop()!;
        let i = item.heapIndex;
        item.heapIndex = -1;
        if (item === tail) return;
        if (this.compare(tail, item) < 0) {
            tail.heapIndex = i;
            this.rise(tail);
            return;
        }
        for (;;) {
            let child = i * 2 + 1;
            if (child >= this.items.length) break;
            if (child + 1 < this.items.length && this.compare(this.items[child + 1], this.items[child]) < 0) child++;
            const entry = this.items[child];
            if (this.compare(tail, entry) <= 0) break;
            this.items[i] = entry;
            entry.heapIndex = i;
            i = child;
        }
        this.items[i] = tail;
        tail.heapIndex = i;
    }
}
