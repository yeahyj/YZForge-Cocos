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

/**
 * Dual-Speed Asset Cache with Byte-Budgeted Heavy-Asset LRU & Safe Late-Arrival Leases:
 *
 * - `getSync(key)`: 0-microtask synchronous fast path for resident or warm LRU assets.
 * - `acquire(key, owner)`: Deduplicated physical loads; holds an internal adapter lease while
 *   in flight. If `owner` disposes mid-load, the physical load completes safely and parks/evicts
 *   the asset without leaking or destroying textures still referenced by other views.
 * - Byte-budgeted LRU: Idle zero-ref assets stay warm up to `maxLruBytes`, tracking peak bytes,
 *   evictions, and reload-after-eviction metrics, and purging immediately on `onLowMemory()`.
 */

export interface LoadedAssetPayload<T = unknown> {
    readonly asset: T;
    readonly byteSize?: number;
}

export interface AssetBackendDriver {
    load<K extends AssetKind>(key: AssetKey<K>): Promise<LoadedAssetPayload<AssetTypeMap[K]>>;
    release(key: AssetKey, asset: unknown): void;
}

export interface AssetCacheOptions {
    readonly telemetry?: RuntimeTelemetry;
    /** Maximum byte budget for idle zero-ref assets in LRU (defaults to 32 MiB). */
    readonly maxLruBytes?: number;
    /** Default estimated byte size when neither driver nor `AssetKey` specifies bytes (defaults to 64 KiB). */
    readonly defaultAssetBytes?: number;
}

interface CacheRecord {
    readonly key: AssetKey;
    asset: unknown;
    loaded: boolean;
    byteSize: number;
    activeLeases: number;
    inFlightWaiters: number;
    loadingPromise: Promise<unknown> | null;
}

export class AssetCache implements AssetCacheContract {
    private readonly entries = new Map<string, CacheRecord>();
    /** Insertion-ordered Map used as O(1) LRU queue (`delete` + `set` moves to most-recently-used tail). */
    private readonly idleLru = new Map<string, CacheRecord>();
    private readonly evictedKeys = new Map<string, AssetKey>();
    private readonly lowMemoryListeners: Array<() => void> = [];
    private readonly inFlightBarriers = new Set<Promise<void>>();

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

    constructor(
        private readonly driver: AssetBackendDriver,
        private readonly options: AssetCacheOptions = {},
    ) {
        this.maxLruBytes = options.maxLruBytes ?? 32 * 1024 * 1024;
        this.defaultAssetBytes = options.defaultAssetBytes ?? 64 * 1024;
        forgeInvariant(this.maxLruBytes >= 0, 'FORGE_ASSET_CONFIG_INVALID', 'maxLruBytes must be >= 0');
    }

    onLowMemorySubscribe(listener: () => void): () => void {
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

    /**
     * Synchronous lease acquisition when `getSync(key)` is already warm — 0 microtasks!
     */
    acquireSync<K extends AssetKind>(key: AssetKey<K>, owner: ScopeContract): AssetLease<AssetTypeMap[K]> | undefined {
        forgeInvariant(!this.disposed, 'FORGE_ASSET_CACHE_DISPOSED', 'AssetCache is disposed');
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', `Cannot acquire "${key.id}" on disposed Scope`);
        const record = this.recordFor(key);
        if (!record || !record.loaded) {
            return undefined;
        }
        this.syncHits++;
        const timing = this.options.telemetry?.begin('asset.acquire', key.id);
        const lease = this.mintLease<AssetTypeMap[K]>(record, owner);
        timing?.cache('warm');
        timing?.stage('resources');
        timing?.end('ok');
        return lease;
    }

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
            return Promise.resolve(this.mintLease<AssetTypeMap[K]>(record, owner));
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
            let resolveBarrier!: () => void;
            const barrier = new Promise<void>((r) => {
                resolveBarrier = r;
            });
            this.inFlightBarriers.add(barrier);

            captured.loadingPromise = this.driver
                .load(key)
                .then((loaded) => {
                    const bytes = Math.max(0, loaded.byteSize ?? key.estimatedBytes ?? this.defaultAssetBytes);
                    captured.asset = loaded.asset;
                    captured.byteSize = bytes;
                    captured.loaded = true;
                    captured.loadingPromise = null;
                    this.currentResidentBytes += bytes;
                    this.updatePeakBytes();

                    if (this.disposed) {
                        this.releasePhysicalRecord(captured);
                        throw new ForgeError('FORGE_ASSET_CACHE_DISPOSED', 'AssetCache disposed while loading');
                    }
                    return loaded.asset;
                })
                .catch((err) => {
                    captured.loadingPromise = null;
                    if (!captured.loaded && captured.activeLeases === 0 && captured.inFlightWaiters === 0) {
                        this.entries.delete(key.id);
                    }
                    throw err;
                })
                .finally(() => {
                    this.inFlightBarriers.delete(barrier);
                    resolveBarrier();
                });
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
                if (!targetRecord.loaded && targetRecord.activeLeases === 0 && targetRecord.inFlightWaiters === 0) {
                    this.entries.delete(key.id);
                }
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

    async preload(keys: readonly AssetKey[], owner: ScopeContract): Promise<void> {
        await Promise.all(keys.map((k) => this.acquire(k, owner)));
    }

    private mintLease<T>(record: CacheRecord, owner: ScopeContract): AssetLease<T> {
        return this.createRawPin<T>(record, owner);
    }

    private createRawPin<T>(record: CacheRecord, owner?: ScopeContract): AssetLease<T> {
        if (this.idleLru.has(record.key.id)) {
            this.idleLru.delete(record.key.id);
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

    trimLru(targetBytes = this.maxLruBytes): number {
        const limit = Math.max(0, targetBytes);
        let evicted = 0;
        if (this.currentLruBytes <= limit) return 0;
        const candidates = this.idleLru.entries();
        let remaining = this.idleLru.size;
        while (remaining-- > 0 && this.currentLruBytes > limit) {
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
            this.evictedKeys.set(id, record.key);
            this.releasePhysicalRecord(record);
            evicted++;
        }
        return evicted;
    }

    onLowMemory(): void {
        const listeners = this.lowMemoryListeners.slice();
        for (let i = 0; i < listeners.length; i++) {
            listeners[i]();
        }
        this.trimLru(0);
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

    async whenIdle(): Promise<void> {
        while (this.inFlightBarriers.size > 0) {
            await Promise.allSettled(Array.from(this.inFlightBarriers));
        }
    }

    inspect(): AssetCacheStats {
        let residentCount = 0;
        let activeLeaseCount = 0;
        let inFlightCount = 0;
        for (const record of Array.from(this.entries.values())) {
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

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.trimLru(0);
        for (const record of Array.from(this.entries.values())) {
            if (record.loaded && record.activeLeases === 0 && record.inFlightWaiters === 0) {
                this.releasePhysicalRecord(record);
            }
        }
    }
}
