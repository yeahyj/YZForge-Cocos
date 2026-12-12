import type {
    AssetCacheContract,
    AssetCacheStats,
    AssetTypeMap,
    AssetKind,
    AssetKey,
    AssetLease,
    AssetLoadPriority,
    ScopeContract,
} from '../contracts';
import { AssetLoadQueue } from './asset-queue.ts';
import { AssetDriver, type AssetBackendDriver, type AssetCacheOptions, type CacheRecord } from './asset-driver.ts';
import { ForgeError, forgeInvariant } from '../core/errors';

export type { AssetBackendDriver, AssetCacheOptions, LoadedAssetPayload } from './asset-driver.ts';

// 租约创建时已绑定 owner。调用者接收前的每个异步交付点都可能发生同步销毁。
function deliverLease<T>(lease: AssetLease<T>): AssetLease<T> {
    if (lease.released) throw new ForgeError('FORGE_SCOPE_DISPOSED', 'Scope closed before delivery: ' + lease.key.id);
    return lease;
}

/** 按资源键合并在途加载，用作用域租约管理资源寿命，闲置资源按最近使用顺序回收。 */
export class AssetCache implements AssetCacheContract {
    private readonly entries = new Map<string, CacheRecord>();
    /** 按访问顺序维护闲置条目。重新插入即可移到队尾，回收时从队首开始。 */
    private readonly idleLru = new Map<string, CacheRecord>();
    private readonly evictedKeys = new Map<string, AssetKey>();
    private readonly lowMemoryListeners: Array<() => void> = [];
    private readonly pendingLoads = new Set<Promise<unknown>>();
    private readonly queue: AssetLoadQueue;
    private readonly driver: AssetDriver;
    private samplers?: Set<{ peak: number }>;

    private readonly maxLruBytes: number;
    private readonly defaultAssetBytes: number;
    private currentLruBytes = 0;
    private retainedDependencyBytes = 0;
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
        driver: AssetBackendDriver,
        private readonly options: AssetCacheOptions = {},
    ) {
        this.driver = new AssetDriver(driver, this, this.entries, () => this.disposed);
        this.queue = new AssetLoadQueue(options.maxConcurrentLoads ?? 6);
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

    private recordEviction(key: AssetKey): void {
        this.evictions++;
        if (this.disposed) return;
        // 仅保留最近 256 个逐出键，用于诊断重复加载和键冲突。
        this.evictedKeys.delete(key.id);
        this.evictedKeys.set(key.id, key);
        if (this.evictedKeys.size > 256) this.evictedKeys.delete(this.evictedKeys.keys().next().value!);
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
    acquire<K extends AssetKind>(
        key: AssetKey<K>,
        owner: ScopeContract,
        priority: AssetLoadPriority = 'normal',
    ): Promise<AssetLease<AssetTypeMap[K]>> {
        const timing = this.options.telemetry?.begin('asset.acquire', key.id);
        if (!timing) return this.acquireLease(key, owner, priority);
        const existing = this.recordFor(key);
        timing.cache(existing?.loaded ? 'warm' : existing?.loadingPromise ? 'joined' : 'cold');
        try {
            return this.acquireLease(key, owner, priority).then(
                (lease) => {
                    timing.stage('resources');
                    timing.end(lease.released ? 'cancelled' : 'ok');
                    return deliverLease(lease);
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
        priority: AssetLoadPriority,
    ): Promise<AssetLease<AssetTypeMap[K]>> {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        if (owner.disposed) {
            return Promise.reject(
                new ForgeError('FORGE_SCOPE_DISPOSED', `Cannot acquire "${key.id}" on disposed Scope "${owner.label}"`),
            );
        }

        this.driver.assertExternal();
        let record = this.recordFor(key);
        if (record && record.loaded) {
            return Promise.resolve(this.createRawPin<AssetTypeMap[K]>(record, owner)).then(deliverLease);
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
            const ready = this.driver.prepare(record, priority);
            const task = this.queue.enqueue(
                key.id,
                async () => {
                    const loaded = await this.driver.load(captured);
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
                },
                ready,
            );
            captured.loadingPromise = task;
            this.pendingLoads.add(task);
            const complete = () => {
                this.pendingLoads.delete(task);
                captured.loadingPromise = null;
                if (!captured.loaded && this.entries.get(key.id) === captured) {
                    this.entries.delete(key.id);
                    this.driver.releaseDependencies(captured);
                }
            };
            void task
                .then(complete, complete)
                .catch((error) => console.error('[Forge] Dependency cleanup failed', error));
        }

        const targetRecord = record;
        targetRecord.inFlightWaiters++;
        this.queue.join(key.id, owner, priority, () => {
            this.entries.delete(key.id);
            targetRecord.discardWhenIdle = true;
            const dependencies = targetRecord.dependencies?.owner;
            this.driver.releaseDependencies(targetRecord);
            return dependencies?.inFlightCount ? dependencies.whenSettled() : undefined;
        });

        const rawWait = targetRecord.loadingPromise!.then(
            () => {
                targetRecord.inFlightWaiters--;
                if (priority === 'background' && owner.disposed) targetRecord.discardWhenIdle = true;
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
    async preload(
        keys: readonly AssetKey[],
        owner: ScopeContract,
        priority: AssetLoadPriority = 'normal',
    ): Promise<void> {
        if (!keys.length) return;
        const batch = owner.child('asset-preload');
        try {
            await Promise.all(keys.map(async (key) => this.acquire(key, batch, priority)));
        } catch (error) {
            batch.dispose();
            throw error;
        }
    }

    private removeIdle(record: CacheRecord): void {
        if (this.idleLru.delete(record.key.id)) {
            this.currentLruBytes = Math.max(0, this.currentLruBytes - record.byteSize);
            this.retainedDependencyBytes = Math.max(
                0,
                this.retainedDependencyBytes - (record.dependencies?.bytes ?? 0),
            );
        }
    }

    private createRawPin<T>(record: CacheRecord, owner?: ScopeContract): AssetLease<T> {
        this.removeIdle(record);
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
        if (record.discardWhenIdle || this.maxLruBytes === 0 || record.byteSize > this.maxLruBytes) {
            this.recordEviction(record.key);
            this.releasePhysicalRecord(record);
            return;
        }
        if (!this.idleLru.has(record.key.id)) {
            this.idleLru.set(record.key.id, record);
            this.currentLruBytes += record.byteSize;
            this.retainedDependencyBytes += record.dependencies?.bytes ?? 0;
        }
        this.trimLru(this.maxLruBytes);
    }

    /** 按最近最少使用顺序回收零引用资源，直到达到目标字节数。省略目标时使用缓存预算，返回回收数量。 */
    trimLru(targetBytes = this.maxLruBytes): number {
        const limit = Math.max(0, targetBytes);
        const before = this.evictions;
        if (limit > 0 && this.currentLruBytes + this.retainedDependencyBytes <= limit) return 0;
        const failures: unknown[] = [];
        const candidates = this.idleLru.entries();
        let remaining = this.idleLru.size;
        while (remaining-- > 0 && (limit === 0 || this.currentLruBytes + this.retainedDependencyBytes > limit)) {
            const next = candidates.next();
            if (next.done) break;
            const [, record] = next.value;
            this.removeIdle(record);
            if (record.activeLeases > 0 || record.inFlightWaiters > 0) continue;
            this.recordEviction(record.key);
            // 父项被逐出后，失去最后一个持有者的依赖不能在本轮裁剪中重新回填。
            record.discardWhenIdle = true;
            try {
                this.releasePhysicalRecord(record);
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length) throw new ForgeError('FORGE_ASSET_RELEASE_FAILED', 'Asset release failed', { failures });
        return this.evictions - before;
    }

    /** 响应低内存通知，回收当前可释放的闲置资源。 */
    onLowMemory(): void {
        for (const record of this.entries.values()) if (record.loadingPromise) record.discardWhenIdle = true;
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
            this.driver.release(record, asset);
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
        if (this.samplers?.size) {
            for (const sample of this.samplers) sample.peak = Math.max(sample.peak, this.currentResidentBytes);
        }
    }

    /** 从当前驻留值开始追踪本次测试的峰值。owner 结束时停止采样，返回的读取器保留最后结果。 */
    trackResidentPeak(owner: ScopeContract): () => number {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        const sample = { peak: this.currentResidentBytes };
        const active = (this.samplers ??= new Set());
        owner.onDispose(() => active.delete(sample));
        active.add(sample);
        return () => sample.peak;
    }

    /** 等待正在进行的底层加载结束，适合关闭或测试时使用。 */
    async whenIdle(): Promise<void> {
        while (this.pendingLoads.size > 0) {
            await Promise.allSettled(this.pendingLoads);
        }
    }

    /** 按分包查看当前物理驻留与租约，只在诊断时扫描。 */
    inspectBundles() {
        const totals = new Map<
            string,
            { residentBytes: number; activeLeases: number; inFlight: number; assets: string[] }
        >();
        for (const { key, byteSize, loaded, activeLeases, loadingPromise } of this.entries.values()) {
            let stats = totals.get(key.bundle);
            if (!stats) {
                stats = { residentBytes: 0, activeLeases: 0, inFlight: 0, assets: [] };
                totals.set(key.bundle, stats);
            }
            if (loaded) stats.residentBytes += byteSize;
            if (loadingPromise) stats.inFlight++;
            stats.activeLeases += activeLeases;
            stats.assets.push(key.id);
        }
        return Array.from(totals, ([bundle, stats]) => ({ bundle, ...stats }));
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
            residentBytes: this.currentResidentBytes,
            queuedCount: this.queue.queuedCount,
            runningCount: this.queue.runningCount,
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
        this.queue.dispose();
        this.lowMemoryListeners.length = 0;
        this.samplers?.clear();
        this.evictedKeys.clear();
        // 其余资源由持有者或在途任务在最后一次归还时释放。
        this.trimLru(0);
    }
}
