import type { AssetKey, AssetLease, Disposable, ScopeContract } from '../contracts';
import { forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';
import type { AssetCache } from './asset-cache';
import type { NodeHostAdapter, NodePoolHost, RuntimeNode } from './node-host';

/**
 * Slot-Generation-Guarded Dynamic Sprite Binder & Frame-Sliced NodePool.
 */

export class SpriteSlotBinder<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private generation = 0;
    private requestScope: ScopeContract | null = null;
    private boundKey?: AssetKey;
    private boundOwner?: ScopeContract;
    private disposed = false;

    constructor(
        private readonly host: Pick<NodeHostAdapter<TNode>, 'isDestroyed' | 'setSpriteAsset'>,
        private readonly targetNode: TNode,
        private readonly cache: AssetCache,
        private readonly placeholderAsset: unknown = null,
    ) {}

    get currentGeneration(): number {
        return this.generation;
    }

    /** A warm lease replaces its predecessor immediately. Late loads belong to the current request and node. */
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
        const req = owner.child(`sprite:${key.id}:g${++this.generation}`);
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
                        console.error('[Forge] Sprite binding failed', key.id, error);
                        try {
                            req.dispose();
                        } catch (cleanupError) {
                            console.error('[Forge] Sprite cleanup failed', key.id, cleanupError);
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

    clear(): void {
        this.generation++;
        if (this.requestScope) this.requestScope.dispose();
        else if (!this.host.isDestroyed(this.targetNode))
            this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clear();
    }
}

export interface NodePoolOptions<TNode extends RuntimeNode> {
    readonly maxCapacity?: number;
    readonly nextFrame?: () => Promise<void>;
    readonly onPrepareReuse?: (node: TNode) => void;
    readonly onParkNode?: (node: TNode) => void;
    readonly cacheForLowMemory?: AssetCache;
}

/**
 * Reusable UI/Gameplay NodePool with Frame-Sliced Warmup & Low-Memory Purge.
 */
export class NodePool<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly freeList: TNode[] = [];
    private readonly maxCapacity: number;
    private readonly nextFrame: () => Promise<void>;
    private readonly detachLowMemory: (() => void) | null = null;
    private warmupAbortScope: Scope | null = null;
    private readonly detachOwners = new Map<TNode, () => void>();
    private totalCreated = 0;
    private disposed = false;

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

    get availableCount(): number {
        return this.freeList.length;
    }

    get createdCount(): number {
        return this.totalCreated;
    }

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
        this.host.setActive(node, true);
        this.options.onPrepareReuse?.(node);
        if (owner) {
            const borrowed = node;
            this.detachOwners.set(
                node,
                owner.onDispose(() => this.release(borrowed)),
            );
        }
        return node;
    }

    release(node: TNode): void {
        this.detachOwners.get(node)?.();
        this.detachOwners.delete(node);
        if (this.freeList.includes(node)) return;
        if (this.disposed || this.host.isDestroyed(node)) {
            if (!this.host.isDestroyed(node)) {
                this.host.destroyNode(node);
            }
            return;
        }
        this.host.removeFromParent(node);
        this.host.setActive(node, false);
        this.options.onParkNode?.(node);
        if (this.freeList.length >= this.maxCapacity) {
            this.host.destroyNode(node);
            return;
        }
        if (!this.freeList.includes(node)) {
            this.freeList.push(node);
        }
    }

    /**
     * Frame-sliced warmup creating at most `perFrameBudget` nodes per frame.
     * Immediately halts if `owner` disposes or `onLowMemory()` triggers!
     */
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
                    this.host.setActive(node, false);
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

    cancelWarmup(): void {
        if (this.warmupAbortScope) {
            const s = this.warmupAbortScope;
            this.warmupAbortScope = null;
            s.dispose();
        }
    }

    clear(): number {
        const count = this.freeList.length;
        const nodes = this.freeList.splice(0, count);
        for (let i = 0; i < nodes.length; i++) {
            if (!this.host.isDestroyed(nodes[i])) {
                this.host.destroyNode(nodes[i]);
            }
        }
        return count;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachLowMemory?.();
        this.cancelWarmup();
        this.clear();
    }
}
