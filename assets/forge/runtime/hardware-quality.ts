import type { ClockDriver, Disposable, QualityProfile, QualityTier, ReadonlySignal } from '../contracts';
import { batch, signal } from '../core/signals.ts';
import { forgeInvariant } from '../core/errors.ts';

// 结合设备信息与帧耗时调整画质，短震动在配置的时间窗内合并。

/** 设备短震动强度，分轻、中、重。 */
export type HapticIntensity = 'light' | 'medium' | 'heavy';

/** 宿主上报的热状态，用于调整画质或限制升档。 */
export type ThermalLevel = 'nominal' | 'fair' | 'serious' | 'critical';

/** 首次进入游戏时用于估计画质的设备信息。 */
export interface DeviceHardwareSpec {
    /** 设备内存估值，单位 MB。 */
    readonly ramMb?: number;
    /** CPU 核心数。 */
    readonly cpuCores?: number;
    /** 小游戏提供的性能级别，未知时可省略。 */
    readonly benchmarkLevel?: number; // WeChat/Douyin benchmarkLevel (e.g. -1 unknown, 1..50)
    /** 是否已识别为低端机型。 */
    readonly isLowEndModel?: boolean;
}

/** 实际发送设备震动指令的宿主接口。 */
export interface HapticDriver {
    /** 按指定强度发出短震动。 */
    vibrateShort(intensity: HapticIntensity): void;
    /** 发出一次长震动。 */
    vibrateLong(): void;
}

/** 控制画质升降、统计窗口、触觉反馈和调节冷却。 */
export interface QualityManagerOptions {
    /** 测量升降档冷却和触觉合并间隔的时钟。 */
    readonly clock: ClockDriver;
    /** 用于首次选择画质的硬件信息。 */
    readonly hardware?: DeviceHardwareSpec;
    /** 发送设备震动的可选驱动。 */
    readonly haptics?: HapticDriver;
    /** 帧耗时统计窗口的帧数。 */
    readonly windowSizeFrames?: number;
    /** 触发降档的平均帧耗时阈值，毫秒。 */
    readonly downgradeAvgFrameMs?: number;
    /** 允许升档的平均帧耗时阈值，毫秒。 */
    readonly upgradeAvgFrameMs?: number;
    /** 连续自动升降档间的冷却毫秒数。 */
    readonly cooldownMs?: number;
    /** 相邻短震动的合并时间窗，默认 60 毫秒。 */
    readonly hapticMergeWindowMs?: number;
}

const QUALITY_PROFILES: Readonly<Record<QualityTier, QualityProfile>> = Object.freeze({
    high: Object.freeze({
        tier: 'high',
        targetFps: 60,
        renderScale: 1.0,
        maxParticles: 400,
        enablePostProcess: true,
        shakeScale: 1.0,
    }),
    medium: Object.freeze({
        tier: 'medium',
        targetFps: 60,
        renderScale: 0.85,
        maxParticles: 180,
        enablePostProcess: false,
        shakeScale: 0.75,
    }),
    low: Object.freeze({
        tier: 'low',
        targetFps: 30,
        renderScale: 0.7,
        maxParticles: 60,
        enablePostProcess: false,
        shakeScale: 0.35,
    }),
});

const HAPTIC_RANK: Readonly<Record<HapticIntensity, number>> = {
    light: 1,
    medium: 2,
    heavy: 3,
};

/** 根据内存、核心数、平台性能分级和低端机标志选择初始画质档位。 */
export function evaluateInitialHardwareTier(spec?: DeviceHardwareSpec): QualityTier {
    if (!spec) return 'high';
    if (spec.isLowEndModel) return 'low';
    if (typeof spec.benchmarkLevel === 'number' && spec.benchmarkLevel > 0) {
        if (spec.benchmarkLevel < 15) return 'low';
        if (spec.benchmarkLevel < 30) return 'medium';
    }
    if (typeof spec.ramMb === 'number' && spec.ramMb > 0) {
        if (spec.ramMb <= 3072) return 'low';
        if (spec.ramMb <= 4096) return 'medium';
    }
    if (typeof spec.cpuCores === 'number' && spec.cpuCores > 0 && spec.cpuCores <= 4) {
        return 'medium';
    }
    return 'high';
}

/** 根据设备、帧耗时和温度管理画质，并按设置合并触觉反馈。 */
export class QualityManager implements Disposable {
    private readonly tierSig;
    private readonly profileSig;
    private readonly samples: Float64Array;
    private sampleWrite = 0;
    private sampleCount = 0;
    private sampleTotal = 0;
    private lastTierShiftAtMs = -Infinity;
    private thermalLevel: ThermalLevel = 'nominal';
    private manualLock: QualityTier | null = null;

    // 60ms Android haptic coalescing state
    private hapticsEnabled = true;
    private lastShortHapticAtMs = -Infinity;
    private pendingHapticIntensity: HapticIntensity | null = null;
    private cancelPendingHaptic: (() => void) | null = null;
    private emittedShortHaptics = 0;
    private coalescedShortHaptics = 0;

    private readonly windowSize: number;
    private readonly downgradeAvgMs: number;
    private readonly upgradeAvgMs: number;
    private readonly cooldownMs: number;
    private readonly hapticWindowMs: number;
    private disposed = false;

    /** 传入时钟及可选的硬件信息、触觉驱动和画质阈值。 */
    constructor(private readonly opts: QualityManagerOptions) {
        const initial = evaluateInitialHardwareTier(opts.hardware);
        this.tierSig = signal<QualityTier>(initial);
        this.profileSig = signal<QualityProfile>(QUALITY_PROFILES[initial]);

        const windowSize = opts.windowSizeFrames ?? 60;
        forgeInvariant(
            Number.isSafeInteger(windowSize) && windowSize > 0,
            'FORGE_QUALITY_WINDOW',
            'Invalid frame window',
        );
        this.windowSize = Math.max(10, windowSize);
        this.samples = new Float64Array(this.windowSize);
        this.downgradeAvgMs = opts.downgradeAvgFrameMs ?? 24.0;
        this.upgradeAvgMs = opts.upgradeAvgFrameMs ?? 15.0;
        this.cooldownMs = opts.cooldownMs ?? 5000;
        this.hapticWindowMs = Math.max(1, opts.hapticMergeWindowMs ?? 60);
    }

    /** 当前画质档位的只读信号。 */
    get tier(): ReadonlySignal<QualityTier> {
        return this.tierSig;
    }

    /** 当前实际渲染参数的只读信号。 */
    get profile(): ReadonlySignal<QualityProfile> {
        return this.profileSig;
    }

    /** 锁定手动画质档位，传 null 恢复自动调整。 */
    setManualTier(tier: QualityTier | null): void {
        this.manualLock = tier;
        if (tier !== null) {
            this.applyTier(tier);
        } else this.reportThermalState(this.thermalLevel);
    }

    /** 当当前画质高于上限时强制降到指定档位。 */
    forceDowngradeTo(maxTier: QualityTier): void {
        const order: readonly QualityTier[] = ['low', 'medium', 'high'];
        if (order.indexOf(this.tierSig.peek()) > order.indexOf(maxTier)) {
            this.applyTier(maxTier);
            this.lastTierShiftAtMs = this.opts.clock.monotonicMs();
        }
    }

    /** 传入宿主新的温度状态，供自动画质策略使用。 */
    reportThermalState(level: ThermalLevel): void {
        this.thermalLevel = level;
        if (this.manualLock !== null) return;
        if (level === 'critical') {
            this.forceDowngradeTo('low');
        } else if (level === 'serious') {
            this.forceDowngradeTo('medium');
        }
    }

    /** 每帧传入实际耗时毫秒数，用来更新统计和调整档位。 */
    recordFrame(frameDeltaMs: number): void {
        if (this.disposed || !Number.isFinite(frameDeltaMs) || frameDeltaMs <= 0) return;
        // Clamp background spike outliers > 250ms
        const clamped = Math.min(250, frameDeltaMs);
        // 切档后重新填满窗口，再开始抵扣被覆盖的样本。
        if (this.sampleCount === this.windowSize) this.sampleTotal -= this.samples[this.sampleWrite];
        this.sampleTotal += clamped;
        this.samples[this.sampleWrite] = clamped;
        this.sampleWrite = (this.sampleWrite + 1) % this.windowSize;
        if (this.sampleCount < this.windowSize) {
            this.sampleCount++;
            if (this.sampleCount < this.windowSize) return;
        }
        if (this.manualLock !== null) return;

        const now = this.opts.clock.monotonicMs();
        if (now - this.lastTierShiftAtMs < this.cooldownMs) return;

        const avgMs = this.sampleTotal / this.sampleCount;
        const current = this.tierSig.peek();

        if (avgMs > this.downgradeAvgMs && current !== 'low') {
            const next: QualityTier = current === 'high' ? 'medium' : 'low';
            this.lastTierShiftAtMs = now;
            this.applyTier(next);
        } else if (
            avgMs < this.upgradeAvgMs &&
            current !== 'high' &&
            this.thermalLevel !== 'serious' &&
            this.thermalLevel !== 'critical'
        ) {
            const next: QualityTier = current === 'low' ? 'medium' : 'high';
            this.lastTierShiftAtMs = now;
            this.applyTier(next);
        }
    }

    /** 取得当前采样中 P50、P95 和 P99 帧耗时，单位毫秒。 */
    computeFramePercentiles(): { readonly p50Ms: number; readonly p95Ms: number; readonly p99Ms: number } {
        if (this.sampleCount === 0) {
            return Object.freeze({ p50Ms: 0, p95Ms: 0, p99Ms: 0 });
        }
        const start = (this.sampleWrite + this.windowSize - this.sampleCount) % this.windowSize;
        const sorted = Array.from(
            { length: this.sampleCount },
            (_, index) => this.samples[(start + index) % this.windowSize],
        ).sort((a, b) => a - b);
        const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
        return Object.freeze({
            p50Ms: at(0.5),
            p95Ms: at(0.95),
            p99Ms: at(0.99),
        });
    }

    /** 允许或关闭设备触觉反馈。 */
    setHapticsEnabled(enabled: boolean): void {
        this.hapticsEnabled = enabled;
        if (!enabled) {
            this.cancelPendingHaptic?.();
            this.cancelPendingHaptic = null;
            this.pendingHapticIntensity = null;
        }
    }

    /** 请求一次指定强度的短震动，会考虑设置、前后台及合并时间窗。 */
    vibrateShort(intensity: HapticIntensity = 'medium'): void {
        if (this.disposed || !this.hapticsEnabled || this.opts.clock.background || !this.opts.haptics) {
            return;
        }
        const now = this.opts.clock.monotonicMs();
        const elapsed = now - this.lastShortHapticAtMs;
        if (elapsed >= this.hapticWindowMs) {
            this.lastShortHapticAtMs = now;
            this.emittedShortHaptics++;
            this.opts.haptics.vibrateShort(intensity);
            return;
        }

        // Within 60ms window: coalesce and upgrade intensity
        this.coalescedShortHaptics++;
        if (this.pendingHapticIntensity === null || HAPTIC_RANK[intensity] > HAPTIC_RANK[this.pendingHapticIntensity]) {
            this.pendingHapticIntensity = intensity;
        }
        if (!this.cancelPendingHaptic) {
            const waitMs = Math.max(1, this.hapticWindowMs - elapsed);
            this.cancelPendingHaptic = this.opts.clock.wake(() => {
                this.cancelPendingHaptic = null;
                const nextIntensity = this.pendingHapticIntensity;
                this.pendingHapticIntensity = null;
                if (nextIntensity && !this.disposed && this.hapticsEnabled && !this.opts.clock.background) {
                    this.lastShortHapticAtMs = this.opts.clock.monotonicMs();
                    this.emittedShortHaptics++;
                    this.opts.haptics?.vibrateShort(nextIntensity);
                }
            }, waitMs);
        }
    }

    /** 请求一次长震动，尊重开关和前后台状态。 */
    vibrateLong(): void {
        if (this.disposed || !this.hapticsEnabled || this.opts.clock.background || !this.opts.haptics) return;
        this.opts.haptics.vibrateLong();
    }

    /** 读取已发出及被合并的短震动统计。 */
    inspectHaptics(): { readonly emittedShortCount: number; readonly coalescedShortCount: number } {
        return Object.freeze({
            emittedShortCount: this.emittedShortHaptics,
            coalescedShortCount: this.coalescedShortHaptics,
        });
    }

    private applyTier(tier: QualityTier): void {
        if (this.tierSig.peek() === tier) return;
        this.sampleCount = 0;
        this.sampleTotal = 0;
        batch(() => {
            this.tierSig.set(tier);
            this.profileSig.set(QUALITY_PROFILES[tier]);
        });
    }

    /** 停止调度并清理待处理的触觉请求。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelPendingHaptic?.();
        this.cancelPendingHaptic = null;
    }
}
