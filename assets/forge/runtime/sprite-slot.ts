import type { AssetKey, AssetLease, Disposable, PoolReturnTarget, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';
import type { AssetCache } from './asset-cache';
import type { NodeHostAdapter, RuntimeNode } from './node-host';

/**
 * Slot-Generation-Guarded Dynamic Sprite Binder & Frame-Sliced NodePool.
 */

export class SpriteSlotBinder<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private generation = 0;
    private activeLease: AssetLease<unknown> | null = null;
    private requestScope: ScopeContract | null = null;
    private disposed = false;

    constructor(
        private readonly host: NodeHostAdapter<TNode>,
        private readonly targetNode: TNode,
        private readonly cache: AssetCache,
        private readonly placeholderAsset: unknown = null,
    ) {}

    get currentGeneration(): number {
        return this.generation;
    }

    /**
     * Binds `key` onto `targetNode`:
     * - Warm hit (`acquireSync`): applies sprite in 0 microtasks with zero placeholder flicker!
     * - Cold async load: immediately shows `placeholderAsset`, cancels any prior slot request,
     *   and verifies BOTH `!scope.disposed` AND `generation === currentGen` before applying!
     */
    bind(key: AssetKey<unknown> | null, owner: ScopeContract): void {
        forgeInvariant(!this.disposed, 'FORGE_SPRITE_SLOT_DISPOSED', 'SpriteSlotBinder is disposed');
        const nextGen = ++this.generation;
        this.cancelPendingRequest();

        if (key === null) {
            this.releaseActiveLease();
            this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
            return;
        }

        // Fast path: 0-microtask synchronous warm hit!
        const warmLease = this.cache.acquireSync(key, owner);
        if (warmLease !== undefined) {
            this.releaseActiveLease();
            this.activeLease = warmLease;
            this.host.setSpriteAsset(this.targetNode, warmLease.asset);
            return;
        }

        // Cold path: release stale icon immediately, show placeholder, and load under child Scope
        this.releaseActiveLease();
        this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);

        const reqScope = owner.child(`sprite:${key.id}:g${nextGen}`);
        this.requestScope = reqScope;

        void this.cache.acquire(key, reqScope).then(
            (lease) => {
                if (this.disposed || reqScope.disposed || owner.disposed || this.generation !== nextGen) {
                    lease.release();
                    return;
                }
                this.releaseActiveLease();
                this.activeLease = lease;
                owner.holdLease(lease);
                this.host.setSpriteAsset(this.targetNode, lease.asset);
            },
            (err) => {
                if (err instanceof ForgeError && err.code === 'FORGE_SCOPE_DISPOSED') {
                    return;
                }
                // Keep placeholder visible on transient load failure
            },
        );
    }

    clear(): void {
        this.generation++;
        this.cancelPendingRequest();
        this.releaseActiveLease();
        if (!this.host.isDestroyed(this.targetNode)) {
            this.host.setSpriteAsset(this.targetNode, this.placeholderAsset);
        }
    }

    private cancelPendingRequest(): void {
        if (this.requestScope !== null) {
            const prev = this.requestScope;
            this.requestScope = null;
            prev.dispose();
        }
    }

    private releaseActiveLease(): void {
        if (this.activeLease !== null) {
            const prev = this.activeLease;
            this.activeLease = null;
            prev.release();
        }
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
export class NodePool<TNode extends RuntimeNode = RuntimeNode> implements PoolReturnTarget<TNode>, Disposable {
    private readonly freeList: TNode[] = [];
    private readonly maxCapacity: number;
    private readonly nextFrame: () => Promise<void>;
    private readonly detachLowMemory: (() => void) | null = null;
    private warmupAbortScope: Scope | null = null;
    private totalCreated = 0;
    private disposed = false;

    constructor(
        private readonly host: NodeHostAdapter<TNode>,
        private readonly factory: () => TNode,
        private readonly options: NodePoolOptions<TNode> = {},
    ) {
        this.maxCapacity = options.maxCapacity ?? 256;
        this.nextFrame =
            options.nextFrame ??
            (() =>
                new Promise<void>((resolve) => {
                    setTimeout(resolve, 0);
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
            owner.returnToPool(this, node);
        }
        return node;
    }

    release(node: TNode): void {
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
