import type { AssetKind, ScopeContract } from '../contracts';
import type { CacheRecord } from './asset-driver.ts';

/** 同一资源在一个作用域内的租约和等待数。快照只复制标识与计数。 */
export interface ResourceOwnerSnapshot {
    /** 持有方作用域的实例编号。 */
    readonly id: number;
    /** 作用域的调试名称。 */
    readonly label: string;
    /** 在此作用域内尚未释放的租约数。 */
    readonly leases: number;
    /** 在此作用域内等待交付的次数。 */
    readonly waiters: number;
}

/** 一项资源的可序列化诊断信息，不包含资源对象或作用域引用。 */
export interface ResourceSnapshot {
    /** 全项目资源标识。 */
    readonly id: string;
    /** 所属资源分包。 */
    readonly bundle: string;
    /** 分包内的相对路径。 */
    readonly path: string;
    /** 资源类型。 */
    readonly type: AssetKind;
    /** 加载前是资源键或默认估值，加载后优先使用后端报告的字节数。 */
    readonly byteSize: number;
    /** 依次表示等待依赖、等待并发名额、加载中、超时但底层尚未返回、使用中、闲置。 */
    readonly state: 'dependencies' | 'queued' | 'loading' | 'timed-out' | 'leased' | 'idle';
    /** 从入队到物理加载完成的毫秒数，未完成时计算到采样时刻。 */
    readonly elapsedMs: number;
    /** 当前仍生效的租约数，含父资源对依赖的持有。 */
    readonly activeLeases: number;
    /** 仍需要加载结果的等待方数量。 */
    readonly waiters: number;
    /** 按作用域聚合的持有方和等待方。 */
    readonly owners: readonly ResourceOwnerSnapshot[];
    /** 驱动声明的直接依赖标识，按声明顺序排列。 */
    readonly dependencies: readonly string[];
}

interface Owner {
    readonly id: number;
    readonly label: string;
    leases: number;
    waiters: number;
    stop?: () => void;
}

export function assetNowMs(): number {
    return globalThis.performance?.now?.() ?? Date.now();
}

/** 只在资源有持有者或等待者时记录归属，按需生成快照。 */
export class AssetInspection {
    private readonly owners = new Map<CacheRecord, Map<number, Owner>>();
    private samplers?: Set<{ peak: number }>;
    private closed = false;

    constructor(private readonly entries: ReadonlyMap<string, CacheRecord>) {}

    private owner(record: CacheRecord, scope: ScopeContract): Owner {
        let group = this.owners.get(record);
        if (!group) this.owners.set(record, (group = new Map()));
        let item = group.get(scope.id);
        if (!item) {
            item = { id: scope.id, label: scope.label, leases: 0, waiters: 0 };
            group.set(scope.id, item);
        }
        return item;
    }

    wait(record: CacheRecord, scope: ScopeContract): void {
        const item = this.owner(record, scope);
        item.waiters++;
        if (item.waiters === 1) {
            item.stop = scope.onDispose(() => {
                item.waiters = 0;
                item.stop = undefined;
                this.prune(record, item);
            });
        }
    }

    settled(record: CacheRecord, id: number): void {
        const item = this.owners.get(record)?.get(id);
        if (!item?.waiters || --item.waiters) return;
        item.stop?.();
        item.stop = undefined;
        this.prune(record, item);
    }

    retain(record: CacheRecord, scope: ScopeContract): void {
        if (!this.closed) this.owner(record, scope).leases++;
    }

    release(record: CacheRecord, id: number): void {
        const item = this.owners.get(record)?.get(id);
        if (!item) return;
        item.leases--;
        this.prune(record, item);
    }

    private prune(record: CacheRecord, item: Owner): void {
        if (item.leases || item.waiters) return;
        // Scope 按登记快照逆序关闭，同一批清理中缓存可能已经先行释放。
        const group = this.owners.get(record);
        if (!group) return;
        group.delete(item.id);
        if (!group.size) this.owners.delete(record);
    }

    trackPeak(owner: ScopeContract, peak: number): () => number {
        const sample = { peak };
        const active = (this.samplers ??= new Set());
        owner.onDispose(() => active.delete(sample));
        active.add(sample);
        return () => sample.peak;
    }

    updatePeak(bytes: number): void {
        if (this.samplers?.size) for (const sample of this.samplers) sample.peak = Math.max(sample.peak, bytes);
    }

    resources(): readonly ResourceSnapshot[] {
        if (this.closed) return [];
        const now = assetNowMs();
        return Array.from(this.entries.values(), (record): ResourceSnapshot => {
            const { id, bundle, path, type } = record.key;
            const owners: ResourceOwnerSnapshot[] = [];
            let waiters = 0;
            const group = this.owners.get(record);
            if (group)
                for (const owner of group.values()) {
                    owners.push({ id: owner.id, label: owner.label, leases: owner.leases, waiters: owner.waiters });
                    waiters += owner.waiters;
                }
            return {
                id,
                bundle,
                path,
                type,
                byteSize: record.byteSize,
                state: record.loaded ? (record.activeLeases || waiters ? 'leased' : 'idle') : record.phase,
                elapsedMs: Math.max(0, (record.completedAt ?? now) - record.enqueuedAt),
                activeLeases: record.activeLeases,
                waiters,
                owners,
                dependencies: record.dependencies?.keys.map((child) => child.id) ?? [],
            };
        });
    }

    bundles() {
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

    dispose(): void {
        this.closed = true;
        for (const group of this.owners.values()) for (const item of group.values()) item.stop?.();
        this.owners.clear();
        this.samplers?.clear();
    }
}
