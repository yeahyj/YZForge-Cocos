import type { Disposable, PrivacyGateContract, StorageBackend } from '../contracts';
import { forgeInvariant } from '../core/errors.ts';
export { MemoryGovernor, type MemoryGovernorOptions } from './resource-policy.ts';
export {
    type RewardedAdState,
    type RewardedAdOutcome,
    type RewardedAdDriver,
    type RewardedAdControllerOptions,
    RewardedAdController,
} from './rewarded-ads.ts';
export {
    type PlatformIapTransaction,
    type CashierInvokeResult,
    type ServerVerifyDecision,
    type IapPlatformDriver,
    type IapRecoveryMachineOptions,
    type IapPurchaseResult,
    IapRecoveryMachine,
} from './iap-recovery.ts';
export {
    type HapticIntensity,
    type ThermalLevel,
    type DeviceHardwareSpec,
    type HapticDriver,
    type QualityManagerOptions,
    evaluateInitialHardwareTier,
    QualityManager,
} from './hardware-quality.ts';

// 业务埋点在帧末合并发送，可按隐私同意状态控制采集与上报。

/** 可批量发送或落盘的一条业务埋点。 */
export interface TelemetryEventRecord {
    /** 队列分配的顺序号。 */
    readonly seq: number;
    /** 业务事件名。 */
    readonly event: string;
    /** 记录此事件的毫秒时间戳。 */
    readonly timestampMs: number;
    /** 事件的轻量业务字段。 */
    readonly props: Readonly<Record<string, string | number | boolean | null>>;
    /** 按隐私设置取得的可选设备上下文。 */
    readonly deviceContext?: Readonly<Record<string, string>>;
}

/** 配置埋点发送、排队、隐私检查和离线落盘。 */
export interface TelemetryQueueOptions {
    /** 上传一批事件，成功接收返回 true。 */
    readonly transport: (batch: readonly TelemetryEventRecord[]) => Promise<boolean>;
    /** 在采集设备信息和上报前使用的隐私门禁。 */
    readonly privacy?: PrivacyGateContract;
    /** 可选的设备信息读取函数，配置 privacy 时仅在允许后执行。 */
    readonly readDeviceContext?: () => Readonly<Record<string, string>>;
    /** 把自动发送安排到帧末，可返回取消函数。 */
    readonly scheduleEndOfFrame?: (cb: () => void) => (() => void) | void;
    /** 保存未发送事件的同步存储后端。 */
    readonly storage?: StorageBackend;
    /** 离线队列使用的存储键。 */
    readonly storageKey?: string;
    /** 一批最多发送的事件数。 */
    readonly maxBatchSize?: number;
    /** 内存中最多保留的排队事件数。 */
    readonly maxQueueSize?: number;
    /** 记录事件时间戳的毫秒时钟。 */
    readonly nowMs?: () => number;
}

function isSpoolRecord(record: unknown): record is TelemetryEventRecord {
    if (!record || typeof record !== 'object') return false;
    const { seq, event, timestampMs, props, deviceContext } = record as Partial<TelemetryEventRecord>;
    return (
        typeof seq === 'number' &&
        Number.isSafeInteger(seq) &&
        seq > 0 &&
        seq < Number.MAX_SAFE_INTEGER &&
        typeof event === 'string' &&
        event.trim().length > 0 &&
        Number.isFinite(timestampMs) &&
        !!props &&
        typeof props === 'object' &&
        !Array.isArray(props) &&
        Object.values(props).every(
            (value) =>
                value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value),
        ) &&
        (deviceContext === undefined ||
            (!!deviceContext &&
                typeof deviceContext === 'object' &&
                !Array.isArray(deviceContext) &&
                Object.values(deviceContext).every((value) => typeof value === 'string')))
    );
}

/** 收集业务事件、分批上传并可将未完成事件写到本地以供恢复。 */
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

    /** 传入上传方法，可配置存储、隐私和帧末调度。 */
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

        // 损坏或暂不可读的离线缓存不能阻塞游戏启动，也不能让未验证数据进入发送队列。
        let raw: string | null | undefined;
        try {
            raw = opts.storage?.getItem(this.storageKey);
        } catch {
            return;
        }
        if (!raw) return;
        this.hasSpool = true;
        let records: unknown;
        try {
            records = JSON.parse(raw);
        } catch {
            records = [];
        }
        if (Array.isArray(records)) {
            for (const record of records) {
                if (!isSpoolRecord(record)) {
                    this.droppedEvents++;
                    continue;
                }
                this.buffer.push(record);
                if (record.seq > this.seq) this.seq = record.seq;
                if (this.buffer.length >= this.maxQueueSize + this.maxBatchSize) break;
            }
        }
        if (this.buffer.length) this.armEndOfFrameFlush();
        else this.spoolToDiskSync();
    }

    /** 记录一条事件及简单业务字段，返回是否成功接收。 */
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
        if (this.disposed || this.sending || this.flushScheduled || this.buffer.length === 0) return;
        this.flushScheduled = true;
        const cancel = this.scheduleEndOfFrame(() => {
            this.flushScheduled = false;
            this.cancelFlush = null;
            void this.flushNow();
        });
        this.cancelFlush = typeof cancel === 'function' ? cancel : null;
    }

    /** 立即发送等待中的事件，返回本次成功发送的记录数。 */
    async flushNow(): Promise<number> {
        if (this.disposed || this.sending || this.buffer.length === 0) return 0;

        this.sending = true;
        let flushedCount = 0;
        let retryNewEvents = false;
        try {
            while (this.buffer.length > 0 && !this.disposed) {
                // 上一批等待网络期间，用户可能已经撤回授权。
                if (this.opts.privacy && !this.opts.privacy.consented) break;
                const batch = this.buffer.splice(0, this.maxBatchSize);
                this.inFlight = batch;
                const startedAtSeq = this.seq;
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
                    // 在途时新增事件未登记帧末任务。只为这些事件补调度一次，避免持续失败时空转。
                    retryNewEvents = this.seq !== startedAtSeq;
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
            if (retryNewEvents) this.armEndOfFrameFlush();
        }
    }

    /** 同步将尚未送达的记录保存到配置的后端，返回保存条数。 */
    spoolToDiskSync(): number {
        if (!this.opts.storage) return 0;
        const pending = [...this.inFlight, ...this.buffer];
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

    /** 读取已缓冲、正在发送及丢弃等诊断计数。 */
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

    /** 结束队列并处理尚未发送的事件。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelFlush?.();
        this.cancelFlush = null;
        this.spoolToDiskSync();
        this.buffer.length = 0;
    }
}
