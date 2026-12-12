import { forgeInvariant } from '../../core/errors.ts';

/** 与收益一起写回账本的计时断点。首次记录时将 throughMs 设为当前时间，carryMs 设为 0。 */
export interface OfflineCheckpoint {
    readonly throughMs: number;
    readonly carryMs: number;
}

/** 每个完整周期可领取一次，超出单次离线上限的时长直接过期。 */
export interface OfflinePolicy {
    readonly intervalMs: number;
    readonly capMs: number;
}

/** 周期数供业务生成奖励，next 必须随本次奖励原子提交。 */
export interface OfflinePlan {
    readonly periods: number;
    readonly creditedMs: number;
    readonly skippedMs: number;
    readonly next: OfflineCheckpoint;
}

/**
 * 以外部提供的同一时基计算整数周期，不读设备时间。保留上次未满一周期的余量。
 * 时钟倒退时不移动断点，超长离线后也不能在同一时刻重复领取已过期部分。
 */
export function planOffline(checkpoint: OfflineCheckpoint, nowMs: number, policy: OfflinePolicy): OfflinePlan {
    const { throughMs, carryMs } = checkpoint;
    const { intervalMs, capMs } = policy;
    forgeInvariant(
        Number.isSafeInteger(intervalMs) && intervalMs > 0 && Number.isSafeInteger(capMs) && capMs >= 0,
        'FORGE_OFFLINE_POLICY',
        'Expected a positive interval and a nonnegative cap in whole milliseconds',
    );
    forgeInvariant(
        Number.isSafeInteger(nowMs) &&
            nowMs >= 0 &&
            Number.isSafeInteger(throughMs) &&
            throughMs >= 0 &&
            Number.isSafeInteger(carryMs) &&
            carryMs >= 0 &&
            carryMs < intervalMs,
        'FORGE_OFFLINE_TIME',
        'Invalid timestamp or partial period',
    );
    if (nowMs <= throughMs) return { periods: 0, creditedMs: 0, skippedMs: 0, next: checkpoint };
    const elapsed = nowMs - throughMs;
    const creditedMs = Math.min(elapsed, capMs);
    const available = carryMs + creditedMs;
    forgeInvariant(Number.isSafeInteger(available), 'FORGE_OFFLINE_OVERFLOW', 'Time interval exceeds safe range');
    return {
        periods: Math.floor(available / intervalMs),
        creditedMs,
        skippedMs: elapsed - creditedMs,
        next: { throughMs: nowMs, carryMs: available % intervalMs },
    };
}
