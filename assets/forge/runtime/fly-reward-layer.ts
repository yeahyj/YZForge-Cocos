import type { Disposable } from '../contracts';
import type { NodeHostAdapter, PooledOverlayHost, RuntimeNode } from './node-host';
import { NodePool } from './sprite-slot';

/* ============================================================================
 * 2. FlyRewardLayer — Cross-View World-Coordinate Pooled Flying Rewards
 * ========================================================================== */

export interface Point2D {
    readonly x: number;
    readonly y: number;
}

export interface FlyRewardRequest {
    readonly worldStart: Point2D;
    readonly worldEnd: Point2D | (() => Point2D);
    readonly count: number;
    readonly iconSpriteAsset?: unknown;
    readonly maxBurstIcons?: number;
    readonly spreadRadius?: number;
    readonly staggerMs?: number;
    readonly durationMs?: number;
    readonly arcHeight?: number;
    readonly onArriveEach?: (arrivedIndex: number, totalIcons: number) => void;
    readonly onComplete?: () => void;
}

export interface FlyRewardLayerOptions<TNode extends RuntimeNode> {
    readonly container: TNode;
    readonly host: PooledOverlayHost<TNode> & Pick<NodeHostAdapter<TNode>, 'setScale' | 'setSpriteAsset'>;
    /** Projects cross-view world coordinates into `container` overlay local coordinates. */
    readonly worldToOverlayLocal?: (worldPos: Point2D) => Point2D;
    readonly createIconNode?: () => TNode;
    readonly maxPoolSize?: number;
}

interface ActiveFlyingParticle<TNode extends RuntimeNode> {
    readonly batchId: number;
    readonly index: number;
    readonly totalInBatch: number;
    readonly node: TNode;
    readonly start: Point2D;
    readonly controlOffset: Point2D;
    readonly resolveEnd: () => Point2D;
    readonly delayMs: number;
    readonly durationMs: number;
    elapsedMs: number;
    started: boolean;
    readonly onArriveEach?: (arrivedIndex: number, totalIcons: number) => void;
}

interface ActiveFlyBatch {
    remaining: number;
    readonly onComplete?: () => void;
}

export class FlyRewardLayer<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly pool: NodePool<TNode>;
    private readonly particles: Array<ActiveFlyingParticle<TNode>> = [];
    private readonly batches = new Map<number, ActiveFlyBatch>();
    private readonly project: (worldPos: Point2D) => Point2D;
    private nextBatchId = 0;
    private disposed = false;

    constructor(private readonly opts: FlyRewardLayerOptions<TNode>) {
        this.project = opts.worldToOverlayLocal ?? ((pt) => pt);
        this.opts.host.setInputBlocked(this.opts.container, false);
        this.pool = new NodePool<TNode>(
            opts.host,
            opts.createIconNode ??
                (() => {
                    const n = opts.host.createNode('FlyRewardIcon');
                    opts.host.setSize(n, 48, 48);
                    return n;
                }),
            {
                maxCapacity: Math.max(8, opts.maxPoolSize ?? 32),
                onParkNode: (node: TNode) => {
                    opts.host.setScale(node, 1, 1);
                    opts.host.setOpacity(node, 255);
                },
            },
        );
    }

    /**
     * Spawns a cross-view flying icon burst AFTER economy reward is already durably committed.
     * Closing the source popup never cancels the flight; `skipAll()` settles visual callbacks immediately.
     */
    spawn(request: FlyRewardRequest): number {
        if (this.disposed || request.count <= 0) {
            request.onComplete?.();
            return 0;
        }
        const cap = Math.max(1, request.maxBurstIcons ?? 12);
        const iconCount = Math.min(Math.floor(request.count), cap);
        const spread = Math.max(0, request.spreadRadius ?? 36);
        const staggerMs = Math.max(0, request.staggerMs ?? 35);
        const durationMs = Math.max(100, request.durationMs ?? 520);
        const arcHeight = request.arcHeight ?? 90;

        const startLocal = this.project(request.worldStart);
        const resolveEndLocal =
            typeof request.worldEnd === 'function'
                ? () => this.project((request.worldEnd as () => Point2D)())
                : () => this.project(request.worldEnd as Point2D);

        const batchId = ++this.nextBatchId;
        this.batches.set(batchId, {
            remaining: iconCount,
            onComplete: request.onComplete,
        });

        for (let i = 0; i < iconCount; i++) {
            const angle = (i / iconCount) * Math.PI * 2;
            const radial = iconCount === 1 ? 0 : spread * (0.55 + 0.45 * ((i % 3) / 2));
            const scatterX = Math.cos(angle) * radial;
            const scatterY = Math.sin(angle) * radial + arcHeight;

            const node = this.pool.acquire();
            if (request.iconSpriteAsset !== undefined) {
                this.opts.host.setSpriteAsset(node, request.iconSpriteAsset);
            }
            const delayMs = i * staggerMs;
            this.opts.host.setPosition(node, startLocal.x, startLocal.y);
            this.opts.host.setActive(node, delayMs === 0);
            this.opts.host.appendChild(this.opts.container, node);

            this.particles.push({
                batchId,
                index: i,
                totalInBatch: iconCount,
                node,
                start: startLocal,
                controlOffset: { x: scatterX, y: scatterY },
                resolveEnd: resolveEndLocal,
                delayMs,
                durationMs,
                elapsedMs: 0,
                started: delayMs === 0,
                onArriveEach: request.onArriveEach,
            });
        }
        return iconCount;
    }

    step(dtMs: number): void {
        if (this.disposed || dtMs < 0 || this.particles.length === 0) return;

        let writeIdx = 0;
        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i];
            p.elapsedMs += dtMs;
            if (p.elapsedMs < p.delayMs) {
                this.particles[writeIdx++] = p;
                continue;
            }
            if (!p.started) {
                p.started = true;
                this.opts.host.setActive(p.node, true);
            }
            const flyTime = p.elapsedMs - p.delayMs;
            if (flyTime >= p.durationMs) {
                const end = p.resolveEnd();
                this.opts.host.setPosition(p.node, end.x, end.y);
                this.pool.release(p.node);
                p.onArriveEach?.(p.index, p.totalInBatch);
                this.completeOneInBatch(p.batchId);
                continue;
            }

            const t = flyTime / p.durationMs;
            // Ease-in-out cubic homing along quadratic Bezier
            const u = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            const end = p.resolveEnd();
            const ctrlX = (p.start.x + end.x) * 0.5 + p.controlOffset.x;
            const ctrlY = (p.start.y + end.y) * 0.5 + p.controlOffset.y;
            const inv = 1 - u;
            const x = inv * inv * p.start.x + 2 * inv * u * ctrlX + u * u * end.x;
            const y = inv * inv * p.start.y + 2 * inv * u * ctrlY + u * u * end.y;
            this.opts.host.setPosition(p.node, x, y);

            const popScale = t < 0.2 ? 0.7 + 1.5 * t : 1.0 - 0.15 * ((t - 0.2) / 0.8);
            this.opts.host.setScale(p.node, popScale, popScale);
            this.particles[writeIdx++] = p;
        }
        this.particles.length = writeIdx;
    }

    private completeOneInBatch(batchId: number): void {
        const batch = this.batches.get(batchId);
        if (!batch) return;
        batch.remaining--;
        if (batch.remaining <= 0) {
            this.batches.delete(batchId);
            batch.onComplete?.();
        }
    }

    skipAll(): void {
        const snapshot = this.particles.splice(0);
        for (let i = 0; i < snapshot.length; i++) {
            const p = snapshot[i];
            this.pool.release(p.node);
            p.onArriveEach?.(p.index, p.totalInBatch);
            this.completeOneInBatch(p.batchId);
        }
    }

    trimIdlePool(): number {
        return this.pool.clear();
    }

    inspect(): { readonly activeCount: number; readonly idlePooledCount: number; readonly batchCount: number } {
        return Object.freeze({
            activeCount: this.particles.length,
            idlePooledCount: this.pool.availableCount,
            batchCount: this.batches.size,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        while (this.particles.length > 0) {
            this.pool.release(this.particles.pop()!.node);
        }
        this.batches.clear();
        this.pool.dispose();
    }
}
