import type {
    AssetCacheContract,
    AssetKey,
    Disposable,
    MemoryPressureLevel,
    MemoryReliefReport,
    QualityTier,
    ScopeContract,
    UIManagerContract,
} from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
import { evaluateInitialHardwareTier, type DeviceHardwareSpec, type QualityManager } from './hardware-quality.ts';
import type { AssetCacheOptions } from './asset-cache';

async function waitFrame(owner: ScopeContract, schedule: (tick: () => void) => () => void): Promise<void> {
    let detach = () => {};
    await new Promise<void>((resolve) => {
        const cancel = schedule(resolve);
        if (owner.disposed) {
            resolve();
            cancel();
            return;
        }
        detach = owner.onDispose(() => {
            resolve();
            cancel();
        });
    });
    detach();
}

// 按内存压力逐级清理。中度告警收缩资源与音频缓存，低内存时清理闲置窗口和节点池，严重时回收分包并降低画质。

/** 指定内存告警时可参与回收的各子系统。 */
export interface MemoryGovernorOptions<TNode = unknown> {
    /** 启动期资源预算档位。 */
    readonly tier?: QualityTier;
    /** 提供闲置资源回收的共享缓存。 */
    readonly assets: AssetCacheContract;
    /** 可清理闲置窗口实例的管理器。 */
    readonly ui?: Pick<UIManagerContract<TNode>, 'purgeIdlePool'>;
    /** 在下一帧运行一次，返回取消预约的函数。 */
    readonly scheduleFrame?: (tick: () => void) => () => void;
    /** 可清理闲置播放上下文的音频引擎。 */
    readonly audio?: { trimIdlePool(): number };
    /** 严重告警时用于降低画质的管理器。 */
    readonly quality?: QualityManager;
}

/** 将宿主内存告警映射为分级回收动作，并返回本次实际清理的数据。 */
export class MemoryGovernor<TNode = unknown> implements Disposable {
    private readonly nodePoolTrimmers = new Set<() => number>();
    private readonly bundleCollectors = new Set<() => readonly string[]>();
    private readonly warmups = new Set<ScopeContract>();
    private warmupsHalted = false;
    private disposed = false;

    /** 指定可清理的资源缓存及其他子系统。 */
    constructor(private readonly opts: MemoryGovernorOptions<TNode>) {}

    /** 初始资源预算档位，可用于性能测试分组。 */
    get tier(): QualityTier {
        return this.opts.tier ?? 'medium';
    }

    /** 当前是否已要求暂停预热。 */
    get areWarmupsHalted(): boolean {
        return this.warmupsHalted;
    }

    /** 解除预热暂停标记，供恢复后续预热使用。 */
    resumeWarmups(): void {
        this.warmupsHalted = false;
    }

    /** 分帧预取到闲置缓存，不跨批次持有租约。告警或作用域关闭会中止后续批次。 */
    async prewarm(keys: readonly AssetKey[], owner: ScopeContract, perFrame = 2): Promise<number> {
        forgeInvariant(!this.disposed, 'FORGE_GOVERNOR_DISPOSED', 'MemoryGovernor is disposed');
        forgeInvariant(
            Number.isSafeInteger(perFrame) && perFrame > 0,
            'FORGE_ASSET_CONFIG_INVALID',
            'Invalid batch size',
        );
        if (this.warmupsHalted || !keys.length) return 0;
        const schedule = this.opts.scheduleFrame;
        forgeInvariant(!!schedule, 'FORGE_FRAME_SCHEDULER_MISSING', 'Prewarming requires a frame scheduler');
        const batch = owner.child('resource-prewarm');
        this.warmups.add(batch);
        let completed = 0;
        try {
            while (!batch.disposed && completed < keys.length) {
                await waitFrame(batch, schedule);
                if (batch.disposed) break;
                const group = keys.slice(completed, completed + perFrame);
                // 预热可先结束。宿主已开始的加载仍由缓存和 Scope 追踪并归还迟到的租约。
                const finished = await new Promise<boolean>((resolve, reject) => {
                    const detach = batch.onDispose(() => resolve(false));
                    const requests = group.map(async (key) => {
                        const lease = await this.opts.assets.acquire(key, batch, 'background');
                        lease.release();
                    });
                    void Promise.all(requests).then(() => {
                        detach();
                        resolve(true);
                    }, reject);
                });
                if (!finished) break;
                completed += group.length;
            }
        } finally {
            this.warmups.delete(batch);
            batch.dispose();
        }
        return completed;
    }

    private stopWarmups(): void {
        const failures: unknown[] = [];
        for (const task of this.warmups) {
            try {
                task.dispose();
            } catch (error) {
                failures.push(error);
            }
        }
        this.warmups.clear();
        if (failures.length) throw new ForgeError('FORGE_WARMUP_CANCEL_FAILED', 'Prewarm cleanup failed', { failures });
    }

    /** 登记清理闲置节点池的函数，返回句柄可注销。 */
    registerPoolTrimmer(trimmer: () => number): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_GOVERNOR_DISPOSED', 'MemoryGovernor is disposed');
        this.nodePoolTrimmers.add(trimmer);
        return Object.freeze({
            dispose: () => {
                this.nodePoolTrimmers.delete(trimmer);
            },
        });
    }

    /** 登记回收未使用分包的函数，返回句柄可注销。 */
    registerUnusedBundleCollector(collector: () => readonly string[]): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_GOVERNOR_DISPOSED', 'MemoryGovernor is disposed');
        this.bundleCollectors.add(collector);
        return Object.freeze({
            dispose: () => {
                this.bundleCollectors.delete(collector);
            },
        });
    }

    /** 将小游戏数值告警级别转成框架内存压力等级。 */
    static mapMiniGameWarningLevel(rawLevel?: number): MemoryPressureLevel {
        if (rawLevel === undefined || rawLevel >= 15) return 'critical';
        if (rawLevel >= 10) return 'low';
        return 'moderate';
    }

    /** 按告警等级依次处理资源、窗口或池，并返回本次回收报告。 */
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

        const failures: unknown[] = [];
        const attempt = (cleanup: () => void) => {
            try {
                cleanup();
            } catch (error) {
                failures.push(error);
            }
        };
        attempt(() => this.stopWarmups());
        attempt(() => this.opts.audio?.trimIdlePool());

        if (level === 'moderate') {
            const halfBudget = Math.floor(this.opts.assets.inspect().lruBytes * 0.5);
            attempt(() => {
                trimmedAssetCount += this.opts.assets.trimLru(halfBudget);
            });
        } else {
            // Level 2 (`low`) & Level 3 (`critical`): purge UI keepOne views + node pools + full zero-ref LRU
            if (this.opts.ui) {
                attempt(() => {
                    purgedUiViewCount = this.opts.ui!.purgeIdlePool();
                });
            }
            for (const trimPool of this.nodePoolTrimmers) {
                attempt(() => {
                    releasedPoolNodes += trimPool();
                });
            }
            const before = this.opts.assets.inspect().evictions;
            attempt(() => this.opts.assets.onLowMemory());
            trimmedAssetCount += this.opts.assets.inspect().evictions - before;
        }

        if (level === 'critical') {
            for (const collect of this.bundleCollectors) {
                attempt(() => {
                    for (const name of collect()) releasedBundles.push(name);
                });
            }
            if (this.opts.quality) {
                attempt(() => this.opts.quality!.forceDowngradeTo('low'));
                qualityDowngradedTo = this.opts.quality.tier.peek();
            }
        }

        if (failures.length) throw new ForgeError('FORGE_LOW_MEMORY_FAILED', 'Memory cleanup failed', { failures });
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

    /** 解除已登记的回收函数并停用管理器。 */
    dispose(): void {
        this.disposed = true;
        this.nodePoolTrimmers.clear();
        this.bundleCollectors.clear();
        this.stopWarmups();
    }
}

/** 宿主可按设备能力定制闲置预算、加载并发和告警来源。 */
export interface ResourcePolicyOptions
    extends Omit<AssetCacheOptions, 'telemetry'>, Omit<MemoryGovernorOptions, 'assets' | 'ui'> {
    /** 由宿主按隐私要求提供，框架不会自行读取设备标识。 */
    readonly hardware?: DeviceHardwareSpec;
    /** 传 false 时关闭宿主告警订阅。 */
    readonly subscribeMemoryWarning?: false | ((receive: (level: MemoryPressureLevel) => void) => () => void);
    /** 每次自动回收成功后调用。 */
    readonly onRelief?: (report: MemoryReliefReport) => void;
}

const budgets = {
    low: { mib: 8, concurrency: 2 },
    medium: { mib: 32, concurrency: 6 },
    high: { mib: 64, concurrency: 8 },
};

/** 为同一宿主创建匹配的加载预算和内存管理器。 */
export function createResourcePolicy(options: ResourcePolicyOptions = {}) {
    const tier = options.tier ?? (options.hardware ? evaluateInitialHardwareTier(options.hardware) : 'medium');
    const budget = budgets[tier];
    const cacheOptions: AssetCacheOptions = Object.freeze({
        maxLruBytes: options.maxLruBytes ?? budget.mib * 1024 * 1024,
        maxConcurrentLoads: options.maxConcurrentLoads ?? budget.concurrency,
        loadTimeoutMs: options.loadTimeoutMs,
        defaultAssetBytes: options.defaultAssetBytes,
    });
    return {
        tier,
        cacheOptions,
        attach<TNode>(
            owner: ScopeContract,
            assets: AssetCacheContract,
            ui?: Pick<UIManagerContract<TNode>, 'purgeIdlePool'>,
        ) {
            const governor = new MemoryGovernor({ ...options, tier, assets, ui });
            owner.onDispose(() => governor.dispose());
            if (options.subscribeMemoryWarning) {
                owner.listen<MemoryPressureLevel>(options.subscribeMemoryWarning, (level) => {
                    try {
                        const report = governor.handleMemoryWarning(level);
                        options.onRelief?.(report);
                    } catch (error) {
                        console.error('[Forge] Memory warning handler failed', error);
                    }
                });
            }
            return governor;
        },
    };
}

interface MiniGameMemoryApi {
    onMemoryWarning?(callback: (event?: { level?: number }) => void): void;
    offMemoryWarning?(callback: (event?: { level?: number }) => void): void;
}

/** 按照宿主支持的 API 建立可注销的小游戏告警监听。 */
export function miniGameMemoryWarnings(api?: MiniGameMemoryApi): ResourcePolicyOptions['subscribeMemoryWarning'] {
    if (typeof api?.onMemoryWarning !== 'function' || typeof api.offMemoryWarning !== 'function') return false;
    return (receive) => {
        const callback = (event?: { level?: number }) => receive(MemoryGovernor.mapMiniGameWarningLevel(event?.level));
        api.onMemoryWarning!(callback);
        return () => api.offMemoryWarning!(callback);
    };
}

interface NativeMemoryChannel {
    addNativeEventListener(name: string, receive: (value: string) => void): void;
    removeNativeEventListener(name: string, receive: (value: string) => void): void;
}

/** 原生层在游戏线程转发压力等级。丢弃不符合协议的消息。 */
export function nativeMemoryWarnings(channel?: NativeMemoryChannel): ResourcePolicyOptions['subscribeMemoryWarning'] {
    if (
        typeof channel?.addNativeEventListener !== 'function' ||
        typeof channel.removeNativeEventListener !== 'function'
    )
        return false;
    return (receive) => {
        const callback = (value: string) => {
            if (value === 'critical' || value === 'low' || value === 'moderate') receive(value);
        };
        channel.addNativeEventListener('forge.memoryWarning', callback);
        return () => channel.removeNativeEventListener('forge.memoryWarning', callback);
    };
}
