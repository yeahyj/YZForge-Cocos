import type { Disposable } from '../contracts';
import type { NodeHostAdapter, PooledOverlayHost, RuntimeNode } from './node-host';
import { NodePool } from './sprite-slot';

// 使用节点池显示可排队的浮动文字提示。

/** 控制一条轻提示的显示时间与相同文字的合并行为。 */
export interface ToastShowOptions {
    /** 本条提示显示时长，单位毫秒。 */
    readonly durationMs?: number;
    /** 是否把短时间内相同的提示合并显示。 */
    readonly deduplicate?: boolean;
}

/** 指定提示层容器、并发数量、排队和浮动样式。 */
export interface ToastQueueOptions<TNode extends RuntimeNode> {
    /** 轻提示挂载的父节点。 */
    readonly container: TNode;
    /** 负责显示文本、布局与复用节点的宿主。 */
    readonly host: PooledOverlayHost<TNode> & Pick<NodeHostAdapter<TNode>, 'setLabelText'>;
    /** 按项目样式创建单个提示节点。 */
    readonly createToastNode?: () => TNode;
    /** 同屏可见的提示上限，默认 3。 */
    readonly maxVisible?: number;
    /** 最多允许排队的提示数，默认 16。 */
    readonly maxQueued?: number;
    /** 未单独设置时的显示时长，毫秒。 */
    readonly defaultDurationMs?: number;
    /** 提示浮动的距离。 */
    readonly floatDistance?: number;
    /** 相邻提示沿纵轴的堆叠间距。 */
    readonly stackSpacingY?: number;
    /** 将相同文字合并的时间窗，毫秒。 */
    readonly dedupeWindowMs?: number;
}

/** 一条正在显示的轻提示，包括物理节点、重复计数与剩余表现依据。 */
interface ActiveToastItem<TNode extends RuntimeNode> {
    /** 实际显示文本的节点。 */
    readonly node: TNode;
    /** 当前消息正文。 */
    text: string;
    /** 合并到当前显示项的次数。 */
    repeatCount: number;
    /** 本条已显示的毫秒数。 */
    elapsedMs: number;
    /** 本条总展示时长，毫秒。 */
    durationMs: number;
    /** 当前在同屏提示里的堆叠顺序。 */
    slotOrder: number;
}

/** 尚未取得显示槽位的一条提示。 */
interface QueuedToastEntry {
    /** 待显示的文本内容。 */
    text: string;
    /** 出队后使用的显示时长，毫秒。 */
    durationMs: number;
}

/** 显示可合并、可排队的短文本提示，需要在帧更新中调用 step。 */
export class ToastQueue<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly pool: NodePool<TNode>;
    private readonly active: Array<ActiveToastItem<TNode>> = [];
    private readonly queue: QueuedToastEntry[] = [];
    private readonly maxVisible: number;
    private readonly maxQueued: number;
    private readonly defaultDurationMs: number;
    private readonly floatDistance: number;
    private readonly stackSpacingY: number;
    private readonly dedupeWindowMs: number;
    private disposed = false;

    /** 指定容器、宿主和可选的提示节点样式。 */
    constructor(private readonly opts: ToastQueueOptions<TNode>) {
        this.maxVisible = Math.max(1, opts.maxVisible ?? 3);
        this.maxQueued = Math.max(1, opts.maxQueued ?? 16);
        this.defaultDurationMs = Math.max(200, opts.defaultDurationMs ?? 1600);
        this.floatDistance = opts.floatDistance ?? 56;
        this.stackSpacingY = opts.stackSpacingY ?? 48;
        this.dedupeWindowMs = opts.dedupeWindowMs ?? 500;

        this.opts.host.setInputBlocked(this.opts.container, false);
        this.pool = new NodePool<TNode>(
            opts.host,
            opts.createToastNode ??
                (() => {
                    const n = opts.host.createNode('ToastItem');
                    opts.host.setSize(n, 420, 42);
                    return n;
                }),
            {
                maxCapacity: this.maxVisible + 2,
                onParkNode: (node: TNode) => {
                    opts.host.setOpacity(node, 255);
                },
            },
        );
    }

    /** 显示或排队一条文本，可覆盖显示时长与去重设置。 */
    show(message: string, options: ToastShowOptions = {}): void {
        if (this.disposed) return;
        const text = message.trim();
        if (text.length === 0) return;
        const durationMs = Math.max(200, options.durationMs ?? this.defaultDurationMs);
        const allowDedupe = options.deduplicate ?? true;

        // Coalesce identical consecutive toast still within dedupe window
        if (allowDedupe) {
            const newestActive = this.active.length > 0 ? this.active[this.active.length - 1] : null;
            if (newestActive && newestActive.text === text && newestActive.elapsedMs <= this.dedupeWindowMs) {
                newestActive.repeatCount++;
                newestActive.elapsedMs = Math.min(newestActive.elapsedMs, 120);
                this.opts.host.setLabelText(
                    newestActive.node,
                    newestActive.repeatCount > 1 ? `${text} x${newestActive.repeatCount}` : text,
                );
                return;
            }
            const lastQueued = this.queue.length > 0 ? this.queue[this.queue.length - 1] : null;
            if (lastQueued && lastQueued.text === text) {
                lastQueued.durationMs = durationMs;
                return;
            }
        }

        if (this.active.length < this.maxVisible) {
            this.spawnToastItem({ text, durationMs });
            return;
        }

        if (this.queue.length >= this.maxQueued) {
            this.queue.shift();
        }
        this.queue.push({ text, durationMs });
    }

    private spawnToastItem(entry: QueuedToastEntry): void {
        // Shift existing active toasts upward by 1 stack slot
        for (let i = 0; i < this.active.length; i++) {
            this.active[i].slotOrder++;
        }
        const node = this.pool.acquire();
        this.opts.host.setLabelText(node, entry.text);
        this.opts.host.setPosition(node, 0, 0);
        this.opts.host.setOpacity(node, 0);
        this.opts.host.appendChild(this.opts.container, node);

        const item: ActiveToastItem<TNode> = {
            node,
            text: entry.text,
            repeatCount: 1,
            elapsedMs: 0,
            durationMs: entry.durationMs,
            slotOrder: 0,
        };
        this.active.push(item);
        this.applyItemVisuals(item);
    }

    /** 按经过的毫秒数更新位置、移除到期提示并展示后续消息。 */
    step(dtMs: number): void {
        if (this.disposed || dtMs < 0) return;

        let writeIdx = 0;
        for (let i = 0; i < this.active.length; i++) {
            const item = this.active[i];
            item.elapsedMs += dtMs;
            if (item.elapsedMs >= item.durationMs) {
                this.pool.release(item.node);
            } else {
                this.applyItemVisuals(item);
                this.active[writeIdx++] = item;
            }
        }
        this.active.length = writeIdx;

        while (this.active.length < this.maxVisible && this.queue.length > 0) {
            this.spawnToastItem(this.queue.shift()!);
        }
    }

    private applyItemVisuals(item: ActiveToastItem<TNode>): void {
        const fadeInMs = Math.min(160, item.durationMs * 0.25);
        const fadeOutStartMs = Math.max(fadeInMs, item.durationMs - 240);
        let alpha = 1;
        if (item.elapsedMs < fadeInMs) {
            alpha = fadeInMs > 0 ? item.elapsedMs / fadeInMs : 1;
        } else if (item.elapsedMs > fadeOutStartMs) {
            const outSpan = Math.max(1, item.durationMs - fadeOutStartMs);
            alpha = Math.max(0, 1 - (item.elapsedMs - fadeOutStartMs) / outSpan);
        }

        const progress = Math.min(1, item.elapsedMs / item.durationMs);
        const floatY = progress * this.floatDistance + item.slotOrder * this.stackSpacingY;
        this.opts.host.setPosition(item.node, 0, floatY);
        this.opts.host.setOpacity(item.node, Math.round(alpha * 255));
    }

    /** 移除正在显示和等待中的全部消息。 */
    clear(): void {
        while (this.active.length > 0) {
            this.pool.release(this.active.pop()!.node);
        }
        this.queue.length = 0;
    }

    /** 释放空闲提示节点并返回清理数。 */
    trimIdlePool(): number {
        return this.pool.clear();
    }

    /** 查看可见数、排队数及闲置节点数。 */
    inspect(): { readonly activeCount: number; readonly queuedCount: number; readonly idlePooledCount: number } {
        return Object.freeze({
            activeCount: this.active.length,
            queuedCount: this.queue.length,
            idlePooledCount: this.pool.availableCount,
        });
    }

    /** 清理提示、队列和节点池。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clear();
        this.pool.dispose();
    }
}
