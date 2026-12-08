import type { ClockDriver, Disposable, QualityProfile, QualityTier, ReadonlySignal } from '../contracts';
import { signal } from '../core/signals';

/* ============================================================================
 * 3. QualityManager — Hardware Benchmark + FPS Frame-Time Auto-Tiering +
 *    Android 60ms Coalesced Short Haptics
 * ========================================================================== */

export type HapticIntensity = 'light' | 'medium' | 'heavy';

export type ThermalLevel = 'nominal' | 'fair' | 'serious' | 'critical';

export interface DeviceHardwareSpec {
    readonly ramMb?: number;
    readonly cpuCores?: number;
    readonly benchmarkLevel?: number; // WeChat/Douyin benchmarkLevel (e.g. -1 unknown, 1..50)
    readonly isLowEndModel?: boolean;
}

export interface HapticDriver {
    vibrateShort(intensity: HapticIntensity): void;
    vibrateLong(): void;
}

export interface QualityManagerOptions {
    readonly clock: ClockDriver;
    readonly hardware?: DeviceHardwareSpec;
    readonly haptics?: HapticDriver;
    readonly windowSizeFrames?: number;
    readonly downgradeAvgFrameMs?: number;
    readonly upgradeAvgFrameMs?: number;
    readonly cooldownMs?: number;
    /** Minimum interval for coalescing Android short vibrations; defaults to `60` ms. */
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

export class QualityManager implements Disposable {
    private readonly tierSig;
    private readonly profileSig;
    private readonly samples: Float64Array;
    private sampleWrite = 0;
    private sampleCount = 0;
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

    constructor(private readonly opts: QualityManagerOptions) {
        const initial = evaluateInitialHardwareTier(opts.hardware);
        this.tierSig = signal<QualityTier>(initial);
        this.profileSig = signal<QualityProfile>(QUALITY_PROFILES[initial]);

        this.windowSize = Math.max(10, opts.windowSizeFrames ?? 60);
        this.samples = new Float64Array(this.windowSize);
        this.downgradeAvgMs = opts.downgradeAvgFrameMs ?? 24.0;
        this.upgradeAvgMs = opts.upgradeAvgFrameMs ?? 15.0;
        this.cooldownMs = opts.cooldownMs ?? 5000;
        this.hapticWindowMs = Math.max(1, opts.hapticMergeWindowMs ?? 60);
    }

    get tier(): ReadonlySignal<QualityTier> {
        return this.tierSig;
    }

    get profile(): ReadonlySignal<QualityProfile> {
        return this.profileSig;
    }

    setManualTier(tier: QualityTier | null): void {
        this.manualLock = tier;
        if (tier !== null) {
            this.applyTier(tier);
        }
    }

    forceDowngradeTo(maxTier: QualityTier): void {
        const order: readonly QualityTier[] = ['low', 'medium', 'high'];
        if (order.indexOf(this.tierSig.peek()) > order.indexOf(maxTier)) {
            this.applyTier(maxTier);
            this.lastTierShiftAtMs = this.opts.clock.monotonicMs();
        }
    }

    reportThermalState(level: ThermalLevel): void {
        this.thermalLevel = level;
        if (this.manualLock !== null) return;
        if (level === 'critical') {
            this.forceDowngradeTo('low');
        } else if (level === 'serious') {
            this.forceDowngradeTo('medium');
        }
    }

    recordFrame(frameDeltaMs: number): void {
        if (this.disposed || !Number.isFinite(frameDeltaMs) || frameDeltaMs <= 0) return;
        // Clamp background spike outliers > 250ms
        const clamped = Math.min(250, frameDeltaMs);
        this.samples[this.sampleWrite] = clamped;
        this.sampleWrite = (this.sampleWrite + 1) % this.windowSize;
        if (this.sampleCount < this.windowSize) {
            this.sampleCount++;
            if (this.sampleCount < this.windowSize) return;
        }
        if (this.manualLock !== null) return;

        const now = this.opts.clock.monotonicMs();
        if (now - this.lastTierShiftAtMs < this.cooldownMs) return;

        let sum = 0;
        for (let i = 0; i < this.sampleCount; i++) {
            sum += this.samples[i];
        }
        const avgMs = sum / this.sampleCount;
        const current = this.tierSig.peek();

        if (avgMs > this.downgradeAvgMs && current !== 'low') {
            const next: QualityTier = current === 'high' ? 'medium' : 'low';
            this.applyTier(next);
            this.lastTierShiftAtMs = now;
            this.sampleCount = 0;
        } else if (
            avgMs < this.upgradeAvgMs &&
            current !== 'high' &&
            this.thermalLevel !== 'serious' &&
            this.thermalLevel !== 'critical'
        ) {
            const next: QualityTier = current === 'low' ? 'medium' : 'high';
            this.applyTier(next);
            this.lastTierShiftAtMs = now;
            this.sampleCount = 0;
        }
    }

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

    setHapticsEnabled(enabled: boolean): void {
        this.hapticsEnabled = enabled;
        if (!enabled) {
            this.cancelPendingHaptic?.();
            this.cancelPendingHaptic = null;
            this.pendingHapticIntensity = null;
        }
    }

    /**
     * Android 60ms coalescing short vibration:
     * - First call fires immediately for zero input-to-haptic latency;
     * - Subsequent triggers within `< 60ms` coalesce into AT MOST one trailing vibration
     *   using the highest requested intensity (`light < medium < heavy`), eliminating Android JNI Binder stalls!
     */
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

    vibrateLong(): void {
        if (this.disposed || !this.hapticsEnabled || this.opts.clock.background || !this.opts.haptics) return;
        this.opts.haptics.vibrateLong();
    }

    inspectHaptics(): { readonly emittedShortCount: number; readonly coalescedShortCount: number } {
        return Object.freeze({
            emittedShortCount: this.emittedShortHaptics,
            coalescedShortCount: this.coalescedShortHaptics,
        });
    }

    private applyTier(tier: QualityTier): void {
        if (this.tierSig.peek() === tier) return;
        this.tierSig.set(tier);
        this.profileSig.set(QUALITY_PROFILES[tier]);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelPendingHaptic?.();
        this.cancelPendingHaptic = null;
    }
}
