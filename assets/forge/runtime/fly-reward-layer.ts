import type { Disposable } from '../contracts';
import type { NodeHostAdapter, PooledOverlayHost, RuntimeNode } from './node-host';
import { NodePool } from './sprite-slot.ts';

// 在覆盖层里复用节点，显示跨界面飞行的奖励图标。

/** 二维坐标。飞行奖励请求的起终点使用世界坐标，显示前由投影函数转换。 */
export interface Point2D {
    /** 横坐标。 */
    readonly x: number;
    /** 纵坐标。 */
    readonly y: number;
}

/** 描述一批奖励图标从哪里飞到哪里及何时通知界面。 */
export interface FlyRewardRequest {
    /** 图标出发的世界坐标。 */
    readonly worldStart: Point2D;
    /** 目标世界坐标。传函数可让图标跟随移动中的目标。 */
    readonly worldEnd: Point2D | (() => Point2D);
    /** 要表现的奖励数量，实际绘制图标受 maxBurstIcons 约束。 */
    readonly count: number;
    /** 可选的图标精灵资源。 */
    readonly iconSpriteAsset?: unknown;
    /** 单批最多显示多少个图标。 */
    readonly maxBurstIcons?: number;
    /** 起飞时分散的半径。 */
    readonly spreadRadius?: number;
    /** 相邻图标错开起飞的毫秒数。 */
    readonly staggerMs?: number;
    /** 单个图标飞行的时长，单位毫秒。 */
    readonly durationMs?: number;
    /** 抛物弧线的高度。 */
    readonly arcHeight?: number;
    /** 每个图标抵达时接收该图标的索引与本批图标总数。 */
    readonly onArriveEach?: (arrivedIndex: number, totalIcons: number) => void;
    /** 整批飞行表现完成时调用，适合刷新视觉反馈。 */
    readonly onComplete?: () => void;
}

/** 飞行奖励层需要的显示容器、节点行为和坐标转换。 */
export interface FlyRewardLayerOptions<TNode extends RuntimeNode> {
    /** 放置飞行图标的覆盖层节点。 */
    readonly container: TNode;
    /** 控制图标布局、精灵资源与节点池的宿主。 */
    readonly host: PooledOverlayHost<TNode> &
        Pick<NodeHostAdapter<TNode>, 'setScale' | 'getSpriteAsset' | 'setSpriteAsset'>;
    /** 将不同界面的世界位置映射到本覆盖层的本地坐标。 */
    readonly worldToOverlayLocal?: (worldPos: Point2D) => Point2D;
    /** 创建单个奖励图标节点。 */
    readonly createIconNode?: () => TNode;
    /** 保留以供下次使用的闲置图标数量上限。 */
    readonly maxPoolSize?: number;
}

/** 一个飞行奖励图标的轨迹、计时和抵达通知。 */
interface ActiveFlyingParticle<TNode extends RuntimeNode> {
    /** 图标所属的奖励批次。 */
    readonly batchId: number;
    /** 此图标在本批次中的顺序。 */
    readonly index: number;
    /** 本批实际显示的图标总数。 */
    readonly totalInBatch: number;
    /** 用于绘制的物理图标节点。 */
    readonly node: TNode;
    /** 飞行起点。 */
    readonly start: Point2D;
    /** 用于塑造飞行弧线的控制点偏移。 */
    readonly controlOffset: Point2D;
    /** 取得当前目标位置，支持移动的目标节点。 */
    readonly resolveEnd: () => Point2D;
    /** 起飞前的延迟，单位毫秒。 */
    readonly delayMs: number;
    /** 该图标的飞行时长，单位毫秒。 */
    readonly durationMs: number;
    /** 已经过去的毫秒数。 */
    elapsedMs: number;
    /** 是否已从延迟阶段进入飞行。 */
    started: boolean;
    /** 该图标抵达时执行的通知。 */
    readonly onArriveEach?: (arrivedIndex: number, totalIcons: number) => void;
}

/** 正在进行的一批飞行奖励图标的完成计数。 */
interface ActiveFlyBatch {
    /** 尚未抵达的图标数。 */
    remaining: number;
    /** 整批完成后的回调。 */
    readonly onComplete?: () => void;
}

/** 从起点向目标位置播放可复用的奖励图标动画，由调用方逐帧推进。 */
export class FlyRewardLayer<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly pool: NodePool<TNode>;
    private readonly particles: Array<ActiveFlyingParticle<TNode>> = [];
    private readonly originalSprites = new WeakMap<TNode, unknown>();
    private readonly batches = new Map<number, ActiveFlyBatch>();
    private readonly project: (worldPos: Point2D) => Point2D;
    private nextBatchId = 0;
    private frameVersion = 0;
    private disposed = false;

    /** 传入图标容器、节点宿主及可选的投影与节点工厂。 */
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
                    if (this.originalSprites.has(node)) {
                        const original = this.originalSprites.get(node);
                        this.originalSprites.delete(node);
                        // 只写宿主无法恢复自定义节点工厂的默认图标，下一次重新创建。
                        if (!opts.host.getSpriteAsset && opts.createIconNode) return opts.host.destroyNode(node);
                        opts.host.setSpriteAsset(node, original);
                    }
                    opts.host.setScale(node, 1, 1);
                    opts.host.setOpacity(node, 255);
                },
            },
        );
    }

    /** 生成一批动画，返回实际生成的图标数量。 */
    spawn(request: FlyRewardRequest): number {
        const cap = Math.max(1, Math.floor(request.maxBurstIcons ?? 12));
        const iconCount = Math.min(Math.floor(request.count), cap);
        if (this.disposed || !Number.isFinite(iconCount) || iconCount <= 0) {
            request.onComplete?.();
            return 0;
        }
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
        // 宿主读取精灵或挂载节点可能失败，整批就绪后再交给逐帧更新。
        const pending: ActiveFlyingParticle<TNode>[] = [];
        try {
            for (let i = 0; i < iconCount && !this.disposed; i++) {
                const angle = (i / iconCount) * Math.PI * 2;
                const radial = iconCount === 1 ? 0 : spread * (0.55 + 0.45 * ((i % 3) / 2));
                const scatterX = Math.cos(angle) * radial;
                const scatterY = Math.sin(angle) * radial + arcHeight;

                const node = this.pool.acquire();
                const delayMs = i * staggerMs;
                pending.push({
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
                if (request.iconSpriteAsset !== undefined) {
                    this.originalSprites.set(node, this.opts.host.getSpriteAsset?.(node) ?? null);
                    this.opts.host.setSpriteAsset(node, request.iconSpriteAsset);
                }
                this.opts.host.setPosition(node, startLocal.x, startLocal.y);
                this.opts.host.setActive(node, delayMs === 0);
                this.opts.host.appendChild(this.opts.container, node);
            }
        } catch (error) {
            this.releaseParticles(pending);
            throw error;
        }
        if (this.disposed) {
            this.releaseParticles(pending);
            return 0;
        }
        this.batches.set(batchId, { remaining: iconCount, onComplete: request.onComplete });
        for (const p of pending) this.particles.push(p);
        return iconCount;
    }

    /** 按经过的毫秒数推进飞行和抵达回调。 */
    step(dtMs: number): void {
        if (this.disposed || dtMs < 0 || this.particles.length === 0) return;

        // 目标和宿主回调可同步结束整批并立即复用节点。旧帧随即失效，不能再写入或归还这些节点。
        const frame = ++this.frameVersion;
        const count = this.particles.length;
        let arrived: Array<ActiveFlyingParticle<TNode>> | undefined;
        for (let i = 0; i < count; i++) {
            const p = this.particles[i];
            p.elapsedMs += dtMs;
            if (p.elapsedMs < p.delayMs) continue;
            if (!p.started) {
                this.opts.host.setActive(p.node, true);
                if (frame !== this.frameVersion) return;
                p.started = true;
            }
            const flyTime = p.elapsedMs - p.delayMs;
            const end = p.resolveEnd();
            if (frame !== this.frameVersion) return;
            if (flyTime >= p.durationMs) {
                this.opts.host.setPosition(p.node, end.x, end.y);
                if (frame !== this.frameVersion) return;
                (arrived ??= []).push(p);
                continue;
            }

            const t = flyTime / p.durationMs;
            // Ease-in-out cubic homing along quadratic Bezier
            const u = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            const ctrlX = (p.start.x + end.x) * 0.5 + p.controlOffset.x;
            const ctrlY = (p.start.y + end.y) * 0.5 + p.controlOffset.y;
            const inv = 1 - u;
            const x = inv * inv * p.start.x + 2 * inv * u * ctrlX + u * u * end.x;
            const y = inv * inv * p.start.y + 2 * inv * u * ctrlY + u * u * end.y;
            this.opts.host.setPosition(p.node, x, y);
            if (frame !== this.frameVersion) return;

            const popScale = t < 0.2 ? 0.7 + 1.5 * t : 1.0 - 0.15 * ((t - 0.2) / 0.8);
            this.opts.host.setScale(p.node, popScale, popScale);
            if (frame !== this.frameVersion) return;
        }
        if (!arrived) return;
        // 目标位置回调或宿主更新抛错时，保留全部图标以供下次推进或清理。
        let writeIdx = 0,
            nextArrival = 0;
        for (const p of this.particles) {
            if (p === arrived[nextArrival]) nextArrival++;
            else this.particles[writeIdx++] = p;
        }
        this.particles.length = writeIdx;
        this.finishParticles(arrived);
    }

    private releaseParticles(particles: ActiveFlyingParticle<TNode>[]): { error: unknown } | undefined {
        let failure: { error: unknown } | undefined;
        for (const p of particles) {
            try {
                this.pool.release(p.node);
            } catch (error) {
                failure ??= { error };
            }
        }
        return failure;
    }

    // 先完成容器更新和节点归还，回调中继续 spawn、skipAll 或 dispose 都不会重新处理已抵达图标。
    private finishParticles(arrived: ActiveFlyingParticle<TNode>[]): void {
        let failure = this.releaseParticles(arrived);
        for (const p of arrived) {
            const batch = this.batches.get(p.batchId);
            if (!batch) continue;
            const last = --batch.remaining === 0;
            if (last) this.batches.delete(p.batchId);
            try {
                p.onArriveEach?.(p.index, p.totalInBatch);
            } catch (error) {
                failure ??= { error };
            }
            if (last && !this.disposed) {
                try {
                    batch.onComplete?.();
                } catch (error) {
                    failure ??= { error };
                }
            }
        }
        if (failure) throw failure.error;
    }

    /** 立即结束正在飞行的图标并完成相应回调。 */
    skipAll(): void {
        this.frameVersion++;
        this.finishParticles(this.particles.splice(0));
    }

    /** 清理闲置图标池并返回清理数。 */
    trimIdlePool(): number {
        return this.pool.clear();
    }

    /** 查看活跃图标数、批次数与闲置节点数。 */
    inspect(): { readonly activeCount: number; readonly idlePooledCount: number; readonly batchCount: number } {
        return Object.freeze({
            activeCount: this.particles.length,
            idlePooledCount: this.pool.availableCount,
            batchCount: this.batches.size,
        });
    }

    /** 结束飞行层并释放节点池。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.frameVersion++;
        this.batches.clear();
        const failure = this.releaseParticles(this.particles.splice(0));
        this.pool.dispose();
        if (failure) throw failure.error;
    }
}
