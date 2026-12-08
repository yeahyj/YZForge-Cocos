import type { Disposable } from '../contracts';
import type { NodeHostAdapter, PooledOverlayHost, RuntimeNode } from './node-host';
import { NodePool } from './sprite-slot';

/* ============================================================================
 * 1. ToastQueue — Pooled Upward-Floating Toast Overlay
 * ========================================================================== */

export interface ToastShowOptions {
    readonly durationMs?: number;
    readonly deduplicate?: boolean;
}

export interface ToastQueueOptions<TNode extends RuntimeNode> {
    readonly container: TNode;
    readonly host: PooledOverlayHost<TNode> & Pick<NodeHostAdapter<TNode>, 'setLabelText'>;
    readonly createToastNode?: () => TNode;
    readonly maxVisible?: number;
    readonly maxQueued?: number;
    readonly defaultDurationMs?: number;
    readonly floatDistance?: number;
    readonly stackSpacingY?: number;
    readonly dedupeWindowMs?: number;
}

interface ActiveToastItem<TNode extends RuntimeNode> {
    readonly node: TNode;
    text: string;
    repeatCount: number;
    elapsedMs: number;
    durationMs: number;
    slotOrder: number;
}

interface QueuedToastEntry {
    text: string;
    durationMs: number;
}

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

    clear(): void {
        while (this.active.length > 0) {
            this.pool.release(this.active.pop()!.node);
        }
        this.queue.length = 0;
    }

    trimIdlePool(): number {
        return this.pool.clear();
    }

    inspect(): { readonly activeCount: number; readonly queuedCount: number; readonly idlePooledCount: number } {
        return Object.freeze({
            activeCount: this.active.length,
            queuedCount: this.queue.length,
            idlePooledCount: this.pool.availableCount,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clear();
        this.pool.dispose();
    }
}
