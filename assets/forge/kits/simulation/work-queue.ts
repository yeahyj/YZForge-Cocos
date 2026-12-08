import { forgeInvariant } from '../../core/errors';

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
