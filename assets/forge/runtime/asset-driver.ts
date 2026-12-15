import type { AssetCacheContract, AssetKey, AssetKind, AssetLoadPriority, AssetTypeMap } from '../contracts';
import { assertSyncValue, ForgeError, forgeInvariant } from '../core/errors.ts';
import { Scope } from '../core/scope.ts';
import type { RuntimeTelemetry } from './telemetry';

/** 资源后端完成加载后交给缓存的结果。 */
export interface LoadedAssetPayload<T = unknown> {
    /** 可分配给视图或游戏逻辑的资产对象。 */
    readonly asset: T;
    /** 实际或估算的资产大小，单位字节。依赖资源由缓存单独计量。 */
    readonly byteSize?: number;
}

/** 接入引擎资源系统所需的加载与释放方法。 */
export interface AssetBackendDriver {
    /** 可选。同步声明所需资源，缓存会在父加载占用并发名额前获取它们，并持有到父资源释放。 */
    dependencies?(key: AssetKey): readonly AssetKey[];
    /**
     * 按声明顺序接收已加载的依赖资源。禁止在此方法中向同一缓存申请资源，包括 await 之后。
     * 缓存能检测同步重入。异步继续执行时没有调用来源信息，超过请求时限后调用方会收到超时错误。
     */
    load<K extends AssetKind>(
        key: AssetKey<K>,
        dependencies: readonly unknown[],
    ): Promise<LoadedAssetPayload<AssetTypeMap[K]>>;
    /** 缓存逐出该资产时归还底层持有。此时依赖资源仍然有效。 */
    release(key: AssetKey, asset: unknown): void;
}

/** 设置闲置资源的内存预算与可选耗时采集。 */
export interface AssetCacheOptions {
    /** 同时交给资源驱动的最大冷加载数，默认 6。 */
    readonly maxConcurrentLoads?: number;
    /** 共享冷加载的总时限，含排队和依赖等待。默认 30 秒，以毫秒指定。 */
    readonly loadTimeoutMs?: number;
    /** 接收资源获取和回收的耗时样本。 */
    readonly telemetry?: RuntimeTelemetry;
    /** 零引用资源的闲置缓存上限，单位字节，默认 32 MiB。 */
    readonly maxLruBytes?: number;
    /** 后端和资源键都未提供大小时的估值，默认 64 KiB。 */
    readonly defaultAssetBytes?: number;
}

interface Dependencies {
    readonly owner: Scope;
    readonly keys: readonly AssetKey[];
    readonly records: CacheRecord[];
    assets: readonly unknown[];
    /** 闲置父资源仍然持有这些依赖。共享依赖按各父项保守计入预算，物理驻留只计一次。 */
    bytes: number;
}

/** 一次物理加载及其等待者、租约和依赖。 */
export interface CacheRecord {
    readonly key: AssetKey;
    readonly enqueuedAt: number;
    completedAt?: number;
    phase: 'dependencies' | 'queued' | 'loading' | 'timed-out';
    asset: unknown;
    loaded: boolean;
    byteSize: number;
    activeLeases: number;
    inFlightWaiters: number;
    loadingPromise: Promise<unknown> | null;
    discardWhenIdle?: boolean;
    dependencies?: Dependencies;
}

const empty = Object.freeze([]);

/** 依赖随父资源共用同一个缓存。只有真正调用后端 load 的阶段占用队列名额。 */
export class AssetDriver {
    private invoking?: string;
    private releasing?: Dependencies[];

    constructor(
        private readonly backend: AssetBackendDriver,
        private readonly cache: Pick<AssetCacheContract, 'acquire'>,
        private readonly entries: ReadonlyMap<string, CacheRecord>,
        private readonly admit: (record: CacheRecord) => AssetLoadPriority | undefined,
    ) {}

    assertExternal(): void {
        forgeInvariant(
            this.invoking === undefined,
            'FORGE_ASSET_DRIVER_REENTRY',
            'Declare resource dependencies using AssetBackendDriver.dependencies() instead of calling acquire() inside the driver',
        );
    }

    private call<T>(key: AssetKey, callback: () => T): T {
        this.invoking = key.id;
        try {
            return callback();
        } finally {
            this.invoking = undefined;
        }
    }

    prepare(record: CacheRecord): Promise<void> | undefined {
        if (!this.backend.dependencies) return;
        // 先把父请求放入共享表，允许同一轮加入、提权或取消。
        return Promise.resolve().then(async () => {
            const { key } = record;
            if (!this.admit(record)) return;
            const keys = this.call(key, () =>
                assertSyncValue(this.backend.dependencies!(key), 'AssetBackendDriver.dependencies'),
            );
            if (!keys.length || !this.admit(record)) return;
            this.checkCycle(key.id, keys);
            const owner = new Scope('asset-dependencies:' + key.id);
            const group: Dependencies = { owner, keys, records: [], assets: empty, bytes: 0 };
            record.dependencies = group;
            group.assets = await Promise.all(
                keys.map(async (dependency) => {
                    const priority = this.admit(record);
                    if (!priority) return;
                    const pending = this.cache.acquire(dependency, owner, priority);
                    // acquire 返回前已发布共享记录。父项在交付前超时也需要回收迟到的依赖。
                    const child = this.entries.get(dependency.id)!;
                    group.records.push(child);
                    const lease = await pending;
                    // 其他依赖可能在交付前失败，导致这一组已释放。
                    if (lease.released) return;
                    group.bytes += child.byteSize + (child.dependencies?.bytes ?? 0);
                    return lease.asset;
                }),
            );
        });
    }

    /** 并行提交的两个根也可能相互等待，需要检查所有已声明的依赖边。 */
    private checkCycle(parent: string, dependencies: readonly AssetKey[]): void {
        const pending: string[] = [];
        const previous = new Map<string, string>();
        const enqueue = (from: string, id: string) => {
            if (previous.has(id)) return;
            pending.push(id);
            previous.set(id, from);
        };
        for (const key of dependencies) enqueue(parent, key.id);
        while (pending.length) {
            const id = pending.pop()!;
            if (id === parent) {
                const cycle = [id];
                let cursor = id;
                do {
                    cursor = previous.get(cursor)!;
                    cycle.push(cursor);
                } while (cursor !== parent);
                cycle.reverse();
                throw new ForgeError('FORGE_ASSET_DEPENDENCY_CYCLE', 'Cyclic dependency: ' + cycle.join(' -> '), {
                    id,
                    cycle,
                });
            }
            const group = this.entries.get(id)?.dependencies;
            if (group) for (const child of group.keys) enqueue(id, child.id);
        }
    }

    load(record: CacheRecord) {
        return this.call(record.key, () => this.backend.load(record.key, record.dependencies?.assets ?? empty));
    }

    release(record: CacheRecord, asset: unknown): void {
        try {
            this.backend.release(record.key, asset);
        } finally {
            this.releaseDependencies(record);
        }
    }

    releaseDependencies(record: CacheRecord): void {
        const group = record.dependencies;
        if (!group) return;
        record.dependencies = undefined;
        if (record.discardWhenIdle) {
            for (const child of group.records) child.discardWhenIdle = true;
        }
        // 归还最后一份租约可能同步逐出下一层资源。每个驱动只在最外层排空依赖，
        // 保证父资源先归还，并在某一路清理抛错后继续清理其余分支。
        if (this.releasing) {
            this.releasing.push(group);
            return;
        }
        const pending = (this.releasing = [group]);
        const failures: unknown[] = [];
        try {
            while (pending.length) {
                try {
                    pending.pop()!.owner.dispose();
                } catch (error) {
                    failures.push(error);
                }
            }
        } finally {
            this.releasing = undefined;
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length)
            throw new ForgeError('FORGE_ASSET_RELEASE_FAILED', 'Dependency cleanup failed', { failures });
    }
}
