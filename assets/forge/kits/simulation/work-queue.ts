import { forgeInvariant } from '../../core/errors';

/** Commands stay in FIFO order until the worker reaches its station and accepts the job. */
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
export function completeWork<T>(queue: T[], job: T): void {
    forgeInvariant(
        queue.length > 0 && Object.is(queue[0], job),
        'FORGE_QUEUE_HEAD',
        'Work may only finish at the head of its queue',
    );
    queue.shift();
}
