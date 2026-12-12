import type {
    AssetCacheContract,
    AssetCacheStats,
    AssetTypeMap,
    AssetKind,
    AssetKey,
    AssetLease,
    ScopeContract,
} from '../contracts';
import type { RuntimeTelemetry } from './telemetry';
import { ForgeError, forgeInvariant } from '../core/errors';

/** 资源后端完成加载后交给缓存的结果。 */

export interface LoadedAssetPayload<T = unknown> {
    /** 可分配给视图或游戏逻辑的资产对象。 */
    readonly asset: T;
    /** 实际或估算的资产大小，单位字节。有值时用于缓存预算。 */
    readonly byteSize?: number;
}

/** 接入引擎资源系统所需的加载与释放方法。 */
export interface AssetBackendDriver {
    /** 按 AssetKey 异步加载并返回资产及可选字节数。 */
    load<K extends AssetKind>(key: AssetKey<K>): Promise<LoadedAssetPayload<AssetTypeMap[K]>>;
    /** 缓存逐出该资产时归还底层持有。 */
    release(key: AssetKey, asset: unknown): void;
}

/** 设置闲置资源的内存预算与可选耗时采集。 */
export interface AssetCacheOptions {
    /** 接收资源获取和回收的耗时样本。 */
    readonly telemetry?: RuntimeTelemetry;
    /** 零引用资源的闲置缓存上限，单位字节，默认 32 MiB。 */
    readonly maxLruBytes?: number;
    /** 后端和资源键都未提供大小时的估值，默认 64 KiB。 */
    readonly defaultAssetBytes?: number;
}

/** 缓存中一个资源的物理对象、在途加载和使用方计数。 */
interface CacheRecord {
    /** 该缓存条目对应的资源键。 */
    readonly key: AssetKey;
    /** 实际加载完成的资源对象。 */
    asset: unknown;
    /** 是否已完成物理加载。 */
    loaded: boolean;
    /** 当前条目的估算字节数。 */
    byteSize: number;
    /** 活跃租约数量。 */
    activeLeases: number;
    /** 正在等待当前加载结果的调用方数量。 */
    inFlightWaiters: number;
    /** 正在共享的底层加载任务。 */
    loadingPromise: Promise<unknown> | null;
}

/** 按资源键合并在途加载，用作用域租约管理资源寿命，闲置资源按最近使用顺序回收。 */
export class AssetCache implements AssetCacheContract {
    private readonly entries = new Map<string, CacheRecord>();
    /** 按访问顺序维护闲置条目。重新插入即可移到队尾，回收时从队首开始。 */
    private readonly idleLru = new Map<string, CacheRecord>();
    private readonly evictedKeys = new Map<string, AssetKey>();
    private readonly lowMemoryListeners: Array<() => void> = [];
    private readonly pendingLoads = new Set<Promise<unknown>>();

    private readonly maxLruBytes: number;
    private readonly defaultAssetBytes: number;
    private currentLruBytes = 0;
    private currentResidentBytes = 0;
    private peakBytes = 0;
    private syncHits = 0;
    private syncMisses = 0;
    private deduplicatedLoads = 0;
    private evictions = 0;
    private reloadsAfterEviction = 0;
    private disposed = false;

    /** 传入引擎加载驱动与可选的闲置缓存预算，通常由启动层创建并共享。 */
    constructor(
        private readonly driver: AssetBackendDriver,
        private readonly options: AssetCacheOptions = {},
    ) {
        this.maxLruBytes = options.maxLruBytes ?? 32 * 1024 * 1024;
        this.defaultAssetBytes = options.defaultAssetBytes ?? 64 * 1024;
        forgeInvariant(
            this.maxLruBytes >= 0 && Number.isFinite(this.defaultAssetBytes) && this.defaultAssetBytes >= 0,
            'FORGE_ASSET_CONFIG_INVALID',
            'Expected a nonnegative LRU budget and a finite nonnegative defaultAssetBytes',
        );
    }

    /** 订阅低内存通知以停止预热或清理自己的缓存，返回取消订阅函数。 */
    onLowMemorySubscribe(listener: () => void): () => void {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        this.lowMemoryListeners.push(listener);
        return () => {
            const idx = this.lowMemoryListeners.indexOf(listener);
            if (idx >= 0) this.lowMemoryListeners.splice(idx, 1);
        };
    }

    private recordFor(key: AssetKey) {
        const record = this.entries.get(key.id);
        const known = record?.key ?? this.evictedKeys.get(key.id);
        forgeInvariant(
            !known || (known.bundle === key.bundle && known.path === key.path && known.type === key.type),
            'FORGE_ASSET_KEY_CONFLICT',
            'Asset id has different bundle, path, or type: ' + key.id,
        );
        return record;
    }

    /** 同步查看已驻留或仍在闲置缓存中的资源。未命中返回 undefined，也不会发起加载。要跨帧持有资产，请用 acquireSync 或 acquire 取得租约。 */
    getSync<K extends AssetKind>(key: AssetKey<K>): AssetTypeMap[K] | undefined {
        const record = this.recordFor(key);
        if (!record || !record.loaded) {
            this.syncMisses++;
            return undefined;
        }
        this.syncHits++;
        // Bump recency if currently idle in LRU
        if (this.idleLru.has(key.id)) {
            this.idleLru.delete(key.id);
            this.idleLru.set(key.id, record);
        }
        return record.asset as AssetTypeMap[K];
    }

    /** 同步获取已缓存资源的租约并绑定 owner。未命中返回 undefined。 */
    acquireSync<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): AssetLease<AssetTypeMap[K]> | undefined {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', `Cannot acquire "${key.id}" on disposed Scope`);
        const record = this.recordFor(key);
        if (!record || !record.loaded) {
            this.syncMisses++;
            return undefined;
        }
        this.syncHits++;
        const timing = this.options.telemetry?.begin('asset.acquire', key.id);
        const lease = this.createRawPin<AssetTypeMap[K]>(record, owner);
        timing?.cache('warm');
        timing?.stage('resources');
        timing?.end('ok');
        return lease;
    }

    /** 异步取得绑定到 owner 的租约。相同键共享在途加载。加载期间 owner 被释放时，以 FORGE_SCOPE_DISPOSED 结束等待。 */
    acquire<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): Promise<AssetLease<AssetTypeMap[K]>> {
        const timing = this.options.telemetry?.begin('asset.acquire', key.id);
        if (!timing) return this.acquireLease(key, owner);
        const existing = this.recordFor(key);
        timing.cache(existing?.loaded ? 'warm' : existing?.loadingPromise ? 'joined' : 'cold');
        try {
            return this.acquireLease(key, owner).then(
                (lease) => {
                    timing.stage('resources');
                    timing.end('ok');
                    return lease;
                },
                (error) => {
                    timing.end(owner.disposed ? 'cancelled' : 'failed');
                    throw error;
                },
            );
        } catch (error) {
            timing.end(owner.disposed ? 'cancelled' : 'failed');
            throw error;
        }
    }

    private acquireLease<K extends AssetKind>(
        key: AssetKey<K>,
        owner: ScopeContract,
    ): Promise<AssetLease<AssetTypeMap[K]>> {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        if (owner.disposed) {
            return Promise.reject(
                new ForgeError('FORGE_SCOPE_DISPOSED', `Cannot acquire "${key.id}" on disposed Scope "${owner.label}"`),
            );
        }

        let record = this.recordFor(key);
        if (record && record.loaded) {
            return Promise.resolve(this.createRawPin<AssetTypeMap[K]>(record, owner));
        }

        if (!record) {
            record = {
                key,
                asset: undefined,
                loaded: false,
                byteSize: key.estimatedBytes ?? this.defaultAssetBytes,
                activeLeases: 0,
                inFlightWaiters: 0,
                loadingPromise: null,
            };
            this.entries.set(key.id, record);
        }

        if (record.loadingPromise !== null) {
            this.deduplicatedLoads++;
        } else {
            if (this.evictedKeys.has(key.id)) {
                this.reloadsAfterEviction++;
            }
            const captured = record;
            // 先发布共享任务，再进入宿主。同步异常、重入和异步失败走同一条清理路径。
            const task = Promise.resolve()
                .then(() => {
                    forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache disposed before loading');
                    return this.driver.load(key);
                })
                .then((loaded) => {
                    const estimate = loaded.byteSize ?? key.estimatedBytes ?? this.defaultAssetBytes;
                    const bytes = Number.isFinite(estimate) && estimate >= 0 ? estimate : this.defaultAssetBytes;
                    captured.asset = loaded.asset;
                    captured.byteSize = bytes;
                    captured.loaded = true;
                    this.currentResidentBytes += bytes;
                    this.updatePeakBytes();

                    if (this.disposed) {
                        this.releasePhysicalRecord(captured);
                        throw new ForgeError('FORGE_ASSET_CACHE_DISPOSED', 'AssetCache disposed while loading');
                    }
                });
            captured.loadingPromise = task;
            this.pendingLoads.add(task);
            const complete = () => {
                this.pendingLoads.delete(task);
                captured.loadingPromise = null;
                if (!captured.loaded) this.entries.delete(key.id);
            };
            void task.then(complete, complete);
        }

        const targetRecord = record;
        targetRecord.inFlightWaiters++;

        const rawWait = targetRecord.loadingPromise!.then(
            () => {
                targetRecord.inFlightWaiters--;
                const pin = this.createRawPin<AssetTypeMap[K]>(targetRecord, owner.disposed ? undefined : owner);
                if (this.disposed) {
                    pin.release();
                    throw new ForgeError('FORGE_ASSET_CACHE_DISPOSED', 'AssetCache disposed while loading');
                }
                return pin;
            },
            (err) => {
                targetRecord.inFlightWaiters--;
                throw err;
            },
        );

        return owner.guardAsync(
            rawWait,
            (latePin) => {
                latePin.release();
            },
            `acquire:${key.id}`,
        );
    }

    /** 并行获取首屏所需的一组资源，租约随 owner 一起释放。 */
    async preload(keys: readonly AssetKey[], owner: ScopeContract): Promise<void> {
        if (!keys.length) return;
        const batch = owner.child('asset-preload');
        try {
            await Promise.all(keys.map(async (key) => this.acquire(key, batch)));
        } catch (error) {
            batch.dispose();
            throw error;
        }
    }

    private createRawPin<T>(record: CacheRecord, owner?: ScopeContract): AssetLease<T> {
        if (this.idleLru.delete(record.key.id)) {
            this.currentLruBytes = Math.max(0, this.currentLruBytes - record.byteSize);
        }
        record.activeLeases++;

        let released = false;
        let detach: (() => void) | undefined;
        const lease: AssetLease<T> = {
            key: record.key,
            asset: record.asset as T,
            get released(): boolean {
                return released;
            },
            release: (): void => {
                if (released) return;
                released = true;
                detach?.();
                detach = undefined;
                record.activeLeases = Math.max(0, record.activeLeases - 1);
                if (record.activeLeases === 0 && record.inFlightWaiters === 0 && record.loaded) {
                    if (this.disposed) {
                        this.releasePhysicalRecord(record);
                    } else {
                        this.parkIntoLru(record);
                    }
                }
            },
        };
        detach = owner?.onDispose(lease.release);
        return lease;
    }

    private parkIntoLru(record: CacheRecord): void {
        if (this.maxLruBytes === 0 || record.byteSize > this.maxLruBytes) {
            this.evictions++;
            this.evictedKeys.set(record.key.id, record.key);
            this.releasePhysicalRecord(record);
            return;
        }
        if (!this.idleLru.has(record.key.id)) {
            this.idleLru.set(record.key.id, record);
            this.currentLruBytes += record.byteSize;
            this.updatePeakBytes();
        }
        this.trimLru(this.maxLruBytes);
    }

    /** 按最近最少使用顺序回收零引用资源，直到达到目标字节数。省略目标时使用缓存预算，返回回收数量。 */
    trimLru(targetBytes = this.maxLruBytes): number {
        const limit = Math.max(0, targetBytes);
        let evicted = 0;
        if (limit > 0 && this.currentLruBytes <= limit) return 0;
        const failures: unknown[] = [];
        const candidates = this.idleLru.entries();
        let remaining = this.idleLru.size;
        while (remaining-- > 0 && (limit === 0 || this.currentLruBytes > limit)) {
            const next = candidates.next();
            if (next.done) break;
            const [id, record] = next.value;
            if (record.activeLeases > 0 || record.inFlightWaiters > 0) {
                this.idleLru.delete(id);
                this.currentLruBytes = Math.max(0, this.currentLruBytes - record.byteSize);
                continue;
            }
            this.idleLru.delete(id);
            this.currentLruBytes = Math.max(0, this.currentLruBytes - record.byteSize);
            this.evictions++;
            if (!this.disposed) this.evictedKeys.set(id, record.key);
            try {
                this.releasePhysicalRecord(record);
                evicted++;
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length) throw new ForgeError('FORGE_ASSET_RELEASE_FAILED', 'Asset release failed', { failures });
        return evicted;
    }

    /** 响应低内存通知，回收当前可释放的闲置资源。 */
    onLowMemory(): void {
        const failures: unknown[] = [];
        for (const listener of this.lowMemoryListeners.slice()) {
            try {
                listener();
            } catch (error) {
                failures.push(error);
            }
        }
        try {
            this.trimLru(0);
        } catch (error) {
            failures.push(error);
        }
        if (failures.length) throw new ForgeError('FORGE_LOW_MEMORY_FAILED', 'Low memory cleanup failed', { failures });
    }

    private releasePhysicalRecord(record: CacheRecord): void {
        if (!record.loaded) return;
        const asset = record.asset;
        record.loaded = false;
        record.asset = undefined;
        this.currentResidentBytes = Math.max(0, this.currentResidentBytes - record.byteSize);
        this.entries.delete(record.key.id);
        const timing = this.options.telemetry?.begin('asset.release', record.key.id);
        try {
            this.driver.release(record.key, asset);
            timing?.stage('release');
            timing?.end('ok');
        } catch (error) {
            timing?.end('failed');
            throw error;
        }
    }

    private updatePeakBytes(): void {
        if (this.currentResidentBytes > this.peakBytes) {
            this.peakBytes = this.currentResidentBytes;
        }
    }

    /** 等待正在进行的底层加载结束，适合关闭或测试时使用。 */
    async whenIdle(): Promise<void> {
        while (this.pendingLoads.size > 0) {
            await Promise.allSettled(this.pendingLoads);
        }
    }

    /** 读取缓存持有数、在途加载和内存估值等诊断数据。 */
    inspect(): AssetCacheStats {
        let residentCount = 0;
        let activeLeaseCount = 0;
        let inFlightCount = 0;
        for (const record of this.entries.values()) {
            if (record.loaded) residentCount++;
            activeLeaseCount += record.activeLeases;
            if (record.loadingPromise !== null) inFlightCount++;
        }
        return Object.freeze({
            ...(this.options.telemetry?.enabled ? { timings: this.options.telemetry.inspect('asset') } : {}),
            residentCount,
            activeLeaseCount,
            inFlightCount,
            lruCount: this.idleLru.size,
            lruBytes: this.currentLruBytes,
            maxLruBytes: this.maxLruBytes,
            peakBytes: this.peakBytes,
            syncHits: this.syncHits,
            syncMisses: this.syncMisses,
            deduplicatedLoads: this.deduplicatedLoads,
            evictions: this.evictions,
            reloadsAfterEviction: this.reloadsAfterEviction,
        });
    }

    /** 关闭缓存并释放可回收的底层资源。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.lowMemoryListeners.length = 0;
        this.evictedKeys.clear();
        // 其余资源由持有者或在途任务在最后一次归还时释放。
        this.trimLru(0);
    }
}
