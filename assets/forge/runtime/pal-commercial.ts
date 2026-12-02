import type {
    AssetCacheContract,
    Disposable,
    MemoryPressureLevel,
    MemoryReliefReport,
    PrivacyGateContract,
    QualityTier,
    StorageBackend,
    UIManagerContract,
} from '../contracts';
import { forgeInvariant } from '../core/errors';
import type { QualityManager } from './hardware-quality';
export {
    type RewardedAdState,
    type RewardedAdOutcome,
    type RewardedAdDriver,
    type RewardedAdControllerOptions,
    RewardedAdController,
} from './rewarded-ads';
export {
    type PlatformIapTransaction,
    type CashierInvokeResult,
    type ServerVerifyDecision,
    type IapPlatformDriver,
    type IapRecoveryMachineOptions,
    type IapPurchaseResult,
    IapRecoveryMachine,
} from './iap-recovery';
export {
    type HapticIntensity,
    type ThermalLevel,
    type DeviceHardwareSpec,
    type HapticDriver,
    type QualityManagerOptions,
    evaluateInitialHardwareTier,
    QualityManager,
} from './hardware-quality';

/* ============================================================================
 * 4. MemoryGovernor — 3-Level Low-Memory Flood Relief
 *    - `moderate` (WeChat/Douyin 5): halt warmups, trim AssetCache LRU 50%, trim audio SFX pool
 *    - `low`      (WeChat/Douyin 10): + purge UIManager keepOne pool + trim AssetCache 100% + trim node pools
 *    - `critical` (WeChat/Douyin 15 / iOS warning / Android TRIM_MEMORY_RUNNING_CRITICAL):
 *                 + release zero-ref chapter bundles + step QualityManager down to `low`
 * ========================================================================== */

export interface MemoryGovernorOptions<TNode = unknown> {
    readonly assets: AssetCacheContract;
    readonly ui?: UIManagerContract<TNode>;
    readonly audio?: { trimIdlePool(): number };
    readonly quality?: QualityManager;
}

export class MemoryGovernor<TNode = unknown> implements Disposable {
    private readonly nodePoolTrimmers = new Set<() => number>();
    private readonly bundleCollectors = new Set<() => readonly string[]>();
    private warmupsHalted = false;
    private disposed = false;

    constructor(private readonly opts: MemoryGovernorOptions<TNode>) {}

    get areWarmupsHalted(): boolean {
        return this.warmupsHalted;
    }

    resumeWarmups(): void {
        this.warmupsHalted = false;
    }

    registerPoolTrimmer(trimmer: () => number): Disposable {
        this.nodePoolTrimmers.add(trimmer);
        return Object.freeze({
            dispose: () => {
                this.nodePoolTrimmers.delete(trimmer);
            },
        });
    }

    registerUnusedBundleCollector(collector: () => readonly string[]): Disposable {
        this.bundleCollectors.add(collector);
        return Object.freeze({
            dispose: () => {
                this.bundleCollectors.delete(collector);
            },
        });
    }

    static mapMiniGameWarningLevel(rawLevel?: number): MemoryPressureLevel {
        if (rawLevel === undefined || rawLevel >= 15) return 'critical';
        if (rawLevel >= 10) return 'low';
        return 'moderate';
    }

    handleMemoryWarning(level: MemoryPressureLevel): MemoryReliefReport {
        if (this.disposed) {
            return Object.freeze({
                level,
                haltedWarmups: false,
                trimmedAssetCount: 0,
                purgedUiViewCount: 0,
                releasedPoolNodes: 0,
                releasedBundles: [],
                qualityDowngradedTo: null,
            });
        }

        // Level 1 (`moderate`): halt warmups + trim 50% LRU + trim idle audio contexts
        this.warmupsHalted = true;
        let trimmedAssetCount = 0;
        let purgedUiViewCount = 0;
        let releasedPoolNodes = 0;
        const releasedBundles: string[] = [];
        let qualityDowngradedTo: QualityTier | null = null;

        this.opts.audio?.trimIdlePool();

        if (level === 'moderate') {
            const halfBudget = Math.floor(this.opts.assets.inspect().lruBytes * 0.5);
            trimmedAssetCount += this.opts.assets.trimLru(halfBudget);
        } else {
            // Level 2 (`low`) & Level 3 (`critical`): purge UI keepOne views + node pools + full zero-ref LRU
            if (this.opts.ui) {
                purgedUiViewCount = this.opts.ui.purgeIdlePool();
            }
            for (const trimPool of this.nodePoolTrimmers) {
                releasedPoolNodes += trimPool();
            }
            const beforeLru = this.opts.assets.inspect().lruCount;
            this.opts.assets.onLowMemory();
            trimmedAssetCount += Math.max(0, beforeLru - this.opts.assets.inspect().lruCount);
        }

        if (level === 'critical') {
            for (const collect of this.bundleCollectors) {
                for (const name of collect()) {
                    releasedBundles.push(name);
                }
            }
            if (this.opts.quality) {
                this.opts.quality.forceDowngradeTo('low');
                qualityDowngradedTo = this.opts.quality.tier.peek();
            }
        }

        return Object.freeze({
            level,
            haltedWarmups: true,
            trimmedAssetCount,
            purgedUiViewCount,
            releasedPoolNodes,
            releasedBundles: Object.freeze(releasedBundles),
            qualityDowngradedTo,
        });
    }

    dispose(): void {
        this.disposed = true;
        this.nodePoolTrimmers.clear();
        this.bundleCollectors.clear();
    }
}

/* ============================================================================
 * 5. TelemetryQueue — End-of-Frame Coalesced Batch Reporter with Privacy Gate
 * ========================================================================== */

export interface TelemetryEventRecord {
    readonly seq: number;
    readonly event: string;
    readonly timestampMs: number;
    readonly props: Readonly<Record<string, string | number | boolean | null>>;
    readonly deviceContext?: Readonly<Record<string, string>>;
}

export interface TelemetryQueueOptions {
    readonly transport: (batch: readonly TelemetryEventRecord[]) => Promise<boolean>;
    readonly privacy?: PrivacyGateContract;
    /** Sensitive device-context provider — ONLY invoked after `privacy.consented === true`! */
    readonly readDeviceContext?: () => Readonly<Record<string, string>>;
    readonly scheduleEndOfFrame?: (cb: () => void) => (() => void) | void;
    readonly storage?: StorageBackend;
    readonly storageKey?: string;
    readonly maxBatchSize?: number;
    readonly maxQueueSize?: number;
    readonly nowMs?: () => number;
}

export class TelemetryQueue implements Disposable {
    private readonly buffer: TelemetryEventRecord[] = [];
    private readonly maxBatchSize: number;
    private readonly maxQueueSize: number;
    private readonly scheduleEndOfFrame: (cb: () => void) => (() => void) | void;
    private readonly storageKey: string;
    private seq = 0;
    private flushScheduled = false;
    private cancelFlush: (() => void) | null = null;
    private sending = false;
    private inFlight: TelemetryEventRecord[] = [];
    private hasSpool = false;
    private sentBatches = 0;
    private sentEvents = 0;
    private droppedEvents = 0;
    private disposed = false;

    constructor(private readonly opts: TelemetryQueueOptions) {
        this.maxBatchSize = Math.max(1, opts.maxBatchSize ?? 25);
        this.maxQueueSize = Math.max(this.maxBatchSize, opts.maxQueueSize ?? 200);
        this.storageKey = opts.storageKey ?? 'forge.telemetry.spool';
        this.scheduleEndOfFrame =
            opts.scheduleEndOfFrame ??
            ((cb) => {
                const handle = setTimeout(cb, 0);
                return () => clearTimeout(handle);
            });

        // Restore any unsent crash/hide spool from disk
        const rawSpool = opts.storage?.getItem(this.storageKey);
        if (rawSpool) {
            try {
                const parsed = JSON.parse(rawSpool) as TelemetryEventRecord[];
                if (Array.isArray(parsed)) {
                    for (
                        let i = 0;
                        i < parsed.length && this.buffer.length < this.maxQueueSize + this.maxBatchSize;
                        i++
                    ) {
                        this.buffer.push(parsed[i]);
                        if (parsed[i].seq > this.seq) this.seq = parsed[i].seq;
                    }
                }
                this.hasSpool = true;
                this.armEndOfFrameFlush();
            } catch {
                opts.storage?.removeItem(this.storageKey);
            }
        }
    }

    track(event: string, props: Readonly<Record<string, string | number | boolean | null>> = {}): boolean {
        if (this.disposed) return false;
        forgeInvariant(event.trim().length > 0, 'FORGE_TELEMETRY_EVENT_INVALID', 'Telemetry event name required');

        // Compliance rule: before privacy consent on APK, NEVER read device context or send SDK telemetry!
        if (this.opts.privacy && !this.opts.privacy.consented) {
            return false;
        }

        let deviceContext: Readonly<Record<string, string>> | undefined;
        if (this.opts.readDeviceContext) {
            deviceContext = this.opts.privacy
                ? this.opts.privacy.readProtectedDeviceInfo('telemetry.deviceContext', this.opts.readDeviceContext)
                : this.opts.readDeviceContext();
        }

        if (this.buffer.length >= this.maxQueueSize) {
            this.buffer.shift();
            this.droppedEvents++;
        }

        this.buffer.push(
            Object.freeze({
                seq: ++this.seq,
                event,
                timestampMs: this.opts.nowMs?.() ?? Date.now(),
                props: Object.freeze({ ...props }),
                ...(deviceContext ? { deviceContext: Object.freeze({ ...deviceContext }) } : {}),
            }),
        );

        this.armEndOfFrameFlush();
        return true;
    }

    private armEndOfFrameFlush(): void {
        if (this.disposed || this.flushScheduled || this.buffer.length === 0) return;
        this.flushScheduled = true;
        const cancel = this.scheduleEndOfFrame(() => {
            this.flushScheduled = false;
            this.cancelFlush = null;
            void this.flushNow();
        });
        this.cancelFlush = typeof cancel === 'function' ? cancel : null;
    }

    async flushNow(): Promise<number> {
        if (this.disposed || this.sending || this.buffer.length === 0) return 0;
        if (this.opts.privacy && !this.opts.privacy.consented) return 0;

        this.sending = true;
        let flushedCount = 0;
        try {
            while (this.buffer.length > 0 && !this.disposed) {
                const batch = this.buffer.splice(0, this.maxBatchSize);
                this.inFlight = batch;
                let ok = false;
                try {
                    ok = await this.opts.transport(batch);
                } catch {
                    ok = false;
                }
                this.inFlight = [];
                if (this.disposed) break;
                if (!ok) {
                    this.buffer.unshift(...batch);
                    this.droppedEvents += this.buffer.splice(this.maxQueueSize).length;
                    break;
                }
                if (this.hasSpool) this.spoolToDiskSync();
                this.sentBatches++;
                this.sentEvents += batch.length;
                flushedCount += batch.length;
            }
            return flushedCount;
        } finally {
            this.sending = false;
        }
    }

    /** Synchronously spools unsent events to storage on `EVENT_HIDE` / shutdown. */
    spoolToDiskSync(): number {
        const pending = [...this.inFlight, ...this.buffer];
        if (!this.opts.storage) return 0;
        try {
            if (!pending.length) {
                if (this.hasSpool) this.opts.storage.removeItem(this.storageKey);
                this.hasSpool = false;
                return 0;
            }
            this.opts.storage.setItem(this.storageKey, JSON.stringify(pending));
            this.hasSpool = true;
            return pending.length;
        } catch {
            return 0;
        }
    }

    inspect(): {
        readonly bufferedCount: number;
        readonly sentBatches: number;
        readonly sentEvents: number;
        readonly droppedEvents: number;
    } {
        return Object.freeze({
            bufferedCount: this.buffer.length,
            sentBatches: this.sentBatches,
            sentEvents: this.sentEvents,
            droppedEvents: this.droppedEvents,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelFlush?.();
        this.cancelFlush = null;
        this.spoolToDiskSync();
        this.buffer.length = 0;
    }
}
