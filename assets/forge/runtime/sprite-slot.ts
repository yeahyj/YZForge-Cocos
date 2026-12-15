import type { AssetCacheContract, AssetKey, AssetLease, Disposable, ScopeContract } from '../contracts';
import { forgeInvariant } from '../core/errors.ts';
import { Scope } from '../core/scope.ts';
import type { AssetCache } from './asset-cache';
import type { NodeHostAdapter, NodePoolHost, RuntimeNode } from './node-host';

/** 管理可复用图片节点的资源租约，快速换图时丢弃上一次请求的迟到结果。 */

export class SpriteSlotBinder<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private generation = 0;
    private requestScope: ScopeContract | null = null;
    private boundKey?: AssetKey;
    private boundOwner?: ScopeContract;
    private disposed = false;

    /** 传入更新精灵的宿主、目标节点与资源缓存。 */
    constructor(
        private readonly host: Pick<NodeHostAdapter<TNode>, 'isDestroyed' | 'setSpriteAsset'>,
        private readonly targetNode: TNode,
        private readonly cache: AssetCacheContract,
        private readonly placeholderAsset: unknown = null,
    ) {}

    /** 当前绑定版本，每次换图或清理都会使旧请求失效。 */
    get currentGeneration(): number {
        return this.generation;
    }

    /** 绑定资源键并归属 owner，传 null 可清空。资源已缓存时同步显示。 */
    bind(key: AssetKey | null, owner: ScopeContract): void {
        forgeInvariant(!this.disposed, 'FORGE_SPRITE_SLOT_DISPOSED', 'SpriteSlotBinder is disposed');
        if (!key || this.host.isDestroyed(this.targetNode)) {
            this.clear();
            return;
        }
        if (
            this.boundKey?.id === key.id &&
            this.boundKey.bundle === key.bundle &&
            this.boundKey.path === key.path &&
            this.boundKey.type === key.type &&
            this.boundOwner === owner &&
            this.requestScope &&
            !this.requestScope.disposed
        )
            return;
        const kind = key.type === 'Font' ? 'font' : 'sprite';
        const req = owner.child(`${kind}:${key.id}:g${++this.generation}`);
        let warm: AssetLease | undefined;
        try {
            warm = this.cache.acquireSync(key, req);
        } catch (error) {
            req.dispose();
            throw error;
        }
        const previous = this.requestScope;
        this.requestScope = req;
        this.boundKey = key;
        this.boundOwner = owner;
        const detach = () => {
            if (this.requestScope !== req) return;
            this.requestScope = null;
            this.boundOwner = undefined;
            this.boundKey = undefined;
            if (!this.host.isDestroyed(this.targetNode))
                this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
        };
        const cancelPending = req.onDispose(detach);
        const attach = (lease: AssetLease) => {
            if (req.disposed || this.requestScope !== req) return;
            if (this.host.isDestroyed(this.targetNode)) {
                req.dispose();
                return;
            }
            // Register after the lease, before touching the host. Even a failing setter detaches before release.
            cancelPending();
            req.onDispose(detach);
            this.host.setSpriteAsset(this.targetNode, lease.asset);
        };
        try {
            if (warm) attach(warm);
            else {
                this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
                void this.cache
                    .acquire(key, req)
                    .then(attach)
                    .catch((error: unknown) => {
                        if (req.disposed) return;
                        console.error('[Forge] Asset binding failed', key.type, key.id, error);
                        try {
                            req.dispose();
                        } catch (cleanupError) {
                            console.error('[Forge] Asset cleanup failed', key.type, key.id, cleanupError);
                        }
                    });
            }
        } catch (error) {
            req.dispose();
            throw error;
        } finally {
            previous?.dispose();
        }
    }

    /** 取消当前绑定、清理显示并释放已有租约。 */
    clear(): void {
        this.generation++;
        if (this.requestScope) this.requestScope.dispose();
        else if (!this.host.isDestroyed(this.targetNode))
            this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
    }

    /** 结束绑定器，取消请求并归还资源。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clear();
    }
}

/** 控制闲置节点上限、预热与节点复用时的清理。 */
export interface NodePoolOptions<TNode extends RuntimeNode> {
    /** 允许保留的闲置节点上限，超过后销毁多余节点。 */
    readonly maxCapacity?: number;
    /** 预热分帧时等待下一帧的函数。 */
    readonly nextFrame?: () => Promise<void>;
    /** 取出节点准备复用时，重置需要重新初始化的状态。 */
    readonly onPrepareReuse?: (node: TNode) => void;
    /** 节点归还停放时，解除旧显示和监听。 */
    readonly onParkNode?: (node: TNode) => void;
    /** 可订阅其低内存通知，以取消预热并清理闲置节点。 */
    readonly cacheForLowMemory?: AssetCache;
}

/** 复用临时特效、提示等经常创建的节点，减少反复实例化。 */
export class NodePool<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly freeList: TNode[] = [];
    private readonly maxCapacity: number;
    private readonly nextFrame: () => Promise<void>;
    private readonly detachLowMemory: (() => void) | null = null;
    private warmupAbortScope: Scope | null = null;
    /** 每次借出有独立的解绑函数，旧 Scope 的销毁快照不能收回新租约。 */
    private readonly borrowed = new WeakMap<TNode, (() => void) | undefined>();
    private totalCreated = 0;
    private disposed = false;

    /** 传入宿主、节点工厂与可选容量、预热和复用回调。 */
    constructor(
        private readonly host: NodePoolHost<TNode>,
        private readonly factory: () => TNode,
        private readonly options: NodePoolOptions<TNode> = {},
    ) {
        this.maxCapacity = options.maxCapacity ?? 256;
        this.nextFrame =
            options.nextFrame ??
            (() =>
                new Promise<void>((resolve) => {
                    if (host.scheduleEndOfFrame) host.scheduleEndOfFrame(resolve);
                    else setTimeout(resolve, 0);
                }));
        if (options.cacheForLowMemory) {
            this.detachLowMemory = options.cacheForLowMemory.onLowMemorySubscribe(() => {
                this.cancelWarmup();
                this.clear();
            });
        }
    }

    /** 当前可立即取出的闲置节点数。 */
    get availableCount(): number {
        return this.freeList.length;
    }

    /** 节点工厂累计成功创建的节点数。 */
    get createdCount(): number {
        return this.totalCreated;
    }

    /** 取出或新建一个节点。传 owner 时，作用域结束后自动归还。 */
    acquire(owner?: ScopeContract): TNode {
        forgeInvariant(!this.disposed, 'FORGE_NODE_POOL_DISPOSED', 'NodePool is disposed');
        forgeInvariant(!owner?.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot acquire a node for a disposed owner');
        let node: TNode | undefined;
        while (this.freeList.length > 0) {
            const candidate = this.freeList.pop()!;
            if (!this.host.isDestroyed(candidate)) {
                node = candidate;
                break;
            }
        }
        if (node === undefined) {
            node = this.factory();
            this.totalCreated++;
        }
        try {
            this.host.setActive(node, true);
            this.options.onPrepareReuse?.(node);
            const borrowed = node;
            const detach = owner?.onDispose(() => {
                if (this.borrowed.get(borrowed) === detach) this.release(borrowed);
            });
            this.borrowed.set(node, detach);
            return node;
        } catch (error) {
            if (!this.host.isDestroyed(node)) this.host.destroyNode(node);
            throw error;
        }
    }

    /** 归还借出的节点，按容量决定停放或销毁。 */
    release(node: TNode): void {
        if (!this.borrowed.has(node)) return;
        this.borrowed.get(node)?.();
        this.borrowed.delete(node);
        if (this.host.isDestroyed(node)) return;
        if (this.disposed) {
            this.host.destroyNode(node);
            return;
        }
        try {
            this.host.removeFromParent(node);
            this.host.setActive(node, false);
            this.options.onParkNode?.(node);
        } catch (error) {
            if (!this.host.isDestroyed(node)) this.host.destroyNode(node);
            throw error;
        }
        if (this.host.isDestroyed(node)) return;
        if (this.disposed || this.freeList.length >= this.maxCapacity) this.host.destroyNode(node);
        else this.freeList.push(node);
    }

    /** 按给定目标数量和每帧预算预建空闲节点。 */
    async warmup(targetCount: number, perFrameBudget = 4, owner?: ScopeContract): Promise<number> {
        forgeInvariant(targetCount >= 0 && perFrameBudget >= 1, 'FORGE_INVALID_WARMUP', 'Invalid warmup budget');
        if (this.disposed || owner?.disposed) return 0;

        this.cancelWarmup();
        const localWarmupScope = new Scope('node-pool-warmup');
        this.warmupAbortScope = localWarmupScope;
        const offOwner = owner ? owner.onDispose(() => localWarmupScope.dispose()) : () => {};

        let createdInWarmup = 0;
        try {
            const cappedTarget = Math.min(this.maxCapacity, targetCount);
            while (this.freeList.length < cappedTarget) {
                if (this.disposed || localWarmupScope.disposed || owner?.disposed) {
                    break;
                }
                const batchSize = Math.min(perFrameBudget, cappedTarget - this.freeList.length);
                for (let i = 0; i < batchSize; i++) {
                    if (this.disposed || localWarmupScope.disposed || owner?.disposed) break;
                    const node = this.factory();
                    this.totalCreated++;
                    try {
                        this.host.setActive(node, false);
                    } catch (error) {
                        if (!this.host.isDestroyed(node)) this.host.destroyNode(node);
                        throw error;
                    }
                    if (localWarmupScope.disposed) {
                        this.host.destroyNode(node);
                        break;
                    }
                    this.freeList.push(node);
                    createdInWarmup++;
                }
                if (this.freeList.length < cappedTarget && !localWarmupScope.disposed && !owner?.disposed) {
                    await this.nextFrame();
                }
            }
        } finally {
            offOwner();
            if (this.warmupAbortScope === localWarmupScope) {
                this.warmupAbortScope = null;
            }
            localWarmupScope.dispose();
        }
        return createdInWarmup;
    }

    /** 取消正在进行的预热。 */
    cancelWarmup(): void {
        if (this.warmupAbortScope) {
            const s = this.warmupAbortScope;
            this.warmupAbortScope = null;
            s.dispose();
        }
    }

    /** 清理当前闲置节点并返回清理数。 */
    clear(): number {
        const count = this.freeList.length;
        const nodes = this.freeList.splice(0, count);
        const failures: unknown[] = [];
        for (const node of nodes) {
            try {
                if (!this.host.isDestroyed(node)) this.host.destroyNode(node);
            } catch (error) {
                failures.push(error);
            }
        }
        forgeInvariant(!failures.length, 'FORGE_NODE_POOL_CLEAR_FAILED', 'Node destruction failed', { failures });
        return count;
    }

    /** 结束节点池并释放其管理的闲置节点。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachLowMemory?.();
        this.cancelWarmup();
        this.clear();
    }
}
