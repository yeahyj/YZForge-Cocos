import type { AssetCacheContract, ClockDriver, QualityTier, ScopeContract } from '../contracts';
import { forgeInvariant } from '../core/errors.ts';
import type { UIManager } from './ui-manager';

/** 测试环境标签。deviceClass 使用实验室机型分组，避免采集个人标识。 */
export interface DeviceProfileContext {
    /** 实际运行的宿主。 */
    readonly platform: 'wechat' | 'douyin' | 'android' | 'ios' | 'web';
    /** 同一设备分组内使用一致的测试环境。 */
    readonly deviceClass: string;
    /** 测试脚本和场景的版本标记。 */
    readonly scenario: string;
    /** 被测构建版本。 */
    readonly build: string;
    /** 起始设备性能档位。 */
    readonly tier: QualityTier;
}

interface DeviceCheckpoint {
    readonly frame: number;
    readonly scopeCount: number;
    readonly cleanupCount: number;
    readonly scopeTasks: number;
    readonly activeLeases: number;
    readonly inFlight: number;
    readonly residentBytes: number;
    readonly lruBytes: number;
    readonly peakBytes: number;
    readonly processBytes?: number;
}

/** 可直接保存为 JSON 的本地测试报告。资源字节为缓存估值，进程占用由宿主另行提供。 */
export interface DeviceProfileReport extends DeviceProfileContext {
    /** 导入端只接受同一格式版本。 */
    readonly schema: 'forge/device/v2';
    /** 从创建到导出或释放期间的最高驻留估值（字节），包含检查点之间的加载。 */
    readonly peakAssetBytes: number;
    /** 前台有效帧间隔总数。 */
    readonly frames: number;
    /** 前台帧间隔中位数。 */
    readonly p50Ms: number;
    /** 前台帧间隔第 95 百分位。 */
    readonly p95Ms: number;
    /** 前台帧间隔第 99 百分位。 */
    readonly p99Ms: number;
    /** 前台最长帧间隔。 */
    readonly maxMs: number;
    /** 在相同操作结束后记录的多轮采样。 */
    readonly checkpoints: readonly DeviceCheckpoint[];
}

/** 仅在显式创建后采样。帧直方图常量空间，导出时计算分位数。 */
export class DeviceProfiler {
    private readonly histogram = new Float64Array(4097);
    private readonly checkpoints: DeviceCheckpoint[] = [];
    private frames = 0;
    private maxMs = 0;

    private readonly session: ScopeContract;
    private readonly readPeak: () => number;
    private watching = false;

    /** 预热后创建。检查点统计 owner 的作用域树，传入 ui 时同时统计独立的窗口树。 */
    constructor(
        private readonly context: DeviceProfileContext,
        private readonly assets: AssetCacheContract,
        private readonly owner: ScopeContract,
        private readonly ui?: Pick<UIManager, 'inspectScopes'>,
    ) {
        this.session = owner.child('device-profiler');
        try {
            this.readPeak = assets.trackResidentPeak(this.session);
        } catch (error) {
            this.session.dispose();
            throw error;
        }
    }

    /** 结束帧和内存采样，之后仍可读出本次报告。 */
    dispose(): void {
        this.session.dispose();
    }

    private requireManualInput(): void {
        forgeInvariant(!this.session.disposed, 'FORGE_SCOPE_DISPOSED', 'Profile is closed');
        forgeInvariant(!this.watching, 'FORGE_PROFILE_ACTIVE', 'A frame subscription is already active');
    }

    /** 订阅前台帧间隔。切后台或时钟换代后重新建立起点。返回提前结束采样的函数。 */
    watch(clock: ClockDriver, onFrame: (tick: () => void) => () => void): () => void {
        this.requireManualInput();
        const sampling = this.session.child('frames');
        this.watching = true;
        sampling.onDispose(() => {
            this.watching = false;
        });
        let previous: number | undefined;
        try {
            sampling.listen<void>(
                (notify) => clock.onStateChange(notify),
                () => {
                    previous = undefined;
                },
            );
            sampling.listen<void>(onFrame, () => {
                if (clock.background) {
                    previous = undefined;
                    return;
                }
                const now = clock.monotonicMs();
                if (previous !== undefined && now > previous) this.addFrame(now - previous);
                previous = now;
            });
        } catch (error) {
            sampling.dispose();
            throw error;
        }
        return () => sampling.dispose();
    }

    /** 宿主也可直接提供前台帧间隔，单位毫秒。 */
    recordFrame(deltaMs: number): void {
        this.requireManualInput();
        this.addFrame(deltaMs);
    }

    private addFrame(deltaMs: number): void {
        if (!(deltaMs > 0 && Number.isFinite(deltaMs))) return;
        this.histogram[Math.min(Math.ceil(deltaMs * 2), this.histogram.length - 1)]++;
        this.frames++;
        this.maxMs = Math.max(this.maxMs, deltaMs);
    }

    /** 每轮返回同一稳定界面后调用。可选参数为同口径的实测进程字节数。 */
    checkpoint(processBytes?: number): void {
        forgeInvariant(!this.session.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot sample a disposed scope');
        forgeInvariant(this.checkpoints.length < 4096, 'FORGE_PROFILE_FULL', 'Too many checkpoints');
        const stats = this.assets.inspect();
        forgeInvariant(stats.residentBytes !== undefined, 'FORGE_PROFILE_UNAVAILABLE', 'Asset size unavailable');
        const pending = [this.owner.inspect()];
        if (this.ui) pending.push(this.ui.inspectScopes());
        // 子级任务已登记在祖先上，每棵树只统计根的在途数。
        const scopeTasks = pending.reduce((total, root) => total + root.inFlightCount, 0);
        let scopeCount = 0,
            cleanupCount = 0;
        while (pending.length) {
            const scope = pending.pop()!;
            scopeCount++;
            cleanupCount += scope.cleanupCount;
            for (const child of scope.children) pending.push(child);
        }
        this.checkpoints.push(
            Object.freeze({
                frame: this.frames,
                scopeCount,
                cleanupCount,
                scopeTasks,
                activeLeases: stats.activeLeaseCount,
                inFlight: stats.inFlightCount,
                residentBytes: stats.residentBytes,
                lruBytes: stats.lruBytes,
                peakBytes: this.readPeak(),
                processBytes,
            }),
        );
    }

    private percentile(fraction: number): number {
        let rank = Math.ceil(this.frames * fraction);
        for (let i = 0; i < this.histogram.length - 1; i++) {
            rank -= this.histogram[i];
            if (rank <= 0) return Math.min(i / 2, this.maxMs);
        }
        return this.maxMs;
    }

    /** 生成可序列化的报告，不自动上传或写盘。 */
    report(): DeviceProfileReport {
        const { platform, deviceClass, scenario, build, tier } = this.context;
        return Object.freeze({
            schema: 'forge/device/v2',
            platform,
            deviceClass,
            scenario,
            build,
            tier,
            peakAssetBytes: this.readPeak(),
            frames: this.frames,
            p50Ms: this.percentile(0.5),
            p95Ms: this.percentile(0.95),
            p99Ms: this.percentile(0.99),
            maxMs: this.maxMs,
            checkpoints: Object.freeze(this.checkpoints.slice()),
        });
    }
}
