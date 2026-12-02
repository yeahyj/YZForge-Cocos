import type { NodeHostAdapter, RuntimeNode } from './node-host';
import { forgeInvariant } from '../core/errors';
import type { VirtualItemKey, VirtualListLayoutConfig } from '../contracts';
interface NormalizedLayout<T> {
    readonly direction: 'vertical' | 'horizontal';
    readonly columns: number;
    readonly itemWidth: number;
    readonly itemHeight: number | ((item: T, index: number) => number);
    readonly spacingX: number;
    readonly spacingY: number;
    readonly paddingTop: number;
    readonly paddingBottom: number;
    readonly paddingLeft: number;
    readonly paddingRight: number;
    readonly overscanRows: number;
}

export function normalizeLayout<T>(cfg: VirtualListLayoutConfig<T>): NormalizedLayout<T> {
    const columns = cfg.columns ?? 1;
    const overscanRows = cfg.overscanRows ?? 1;
    forgeInvariant(Number.isInteger(columns) && columns >= 1, 'FORGE_VIRTUAL_LIST_LAYOUT', 'columns must be >= 1');
    forgeInvariant(cfg.itemWidth > 0, 'FORGE_VIRTUAL_LIST_LAYOUT', 'itemWidth must be > 0');
    forgeInvariant(
        typeof cfg.itemHeight === 'function' || cfg.itemHeight > 0,
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'itemHeight must be > 0 or a sizing function',
    );
    forgeInvariant(
        Number.isInteger(overscanRows) && overscanRows >= 0,
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'overscanRows must be an integer >= 0',
    );
    return {
        direction: cfg.direction ?? 'vertical',
        columns,
        itemWidth: cfg.itemWidth,
        itemHeight: cfg.itemHeight,
        spacingX: cfg.spacingX ?? 0,
        spacingY: cfg.spacingY ?? 0,
        paddingTop: cfg.paddingTop ?? 0,
        paddingBottom: cfg.paddingBottom ?? 0,
        paddingLeft: cfg.paddingLeft ?? 0,
        paddingRight: cfg.paddingRight ?? 0,
        overscanRows,
    };
}

export class VirtualListGeometry<T> {
    rowOffsets = new Float64Array(0);
    rowHeights = new Float64Array(0);
    contentExtent = 0;
    private readonly horizontal: boolean;
    constructor(private readonly layout: NormalizedLayout<T>) {
        this.horizontal = layout.direction === 'horizontal';
    }
    rebuild(items: readonly T[]): void {
        const rowCount = Math.ceil(items.length / this.layout.columns);
        this.rowOffsets = new Float64Array(rowCount);
        this.rowHeights = new Float64Array(rowCount);
        const startPad = this.horizontal ? this.layout.paddingLeft : this.layout.paddingTop;
        const endPad = this.horizontal ? this.layout.paddingRight : this.layout.paddingBottom;
        const mainSpacing = this.horizontal ? this.layout.spacingX : this.layout.spacingY;

        let cursor = startPad;
        for (let r = 0; r < rowCount; r++) {
            this.rowOffsets[r] = cursor;
            let maxRowExtent = 0;
            const baseIdx = r * this.layout.columns;
            const endCol = Math.min(items.length, baseIdx + this.layout.columns);
            for (let idx = baseIdx; idx < endCol; idx++) {
                const rawH =
                    typeof this.layout.itemHeight === 'function'
                        ? this.layout.itemHeight(items[idx], idx)
                        : this.layout.itemHeight;
                if (rawH > maxRowExtent) maxRowExtent = rawH;
            }
            this.rowHeights[r] = maxRowExtent;
            cursor += maxRowExtent + (r + 1 < rowCount ? mainSpacing : 0);
        }
        this.contentExtent = rowCount === 0 ? startPad + endPad : cursor + endPad;
    }
    firstVisibleRow(offset: number): number {
        const rowCount = this.rowOffsets.length;
        if (rowCount === 0) return 0;
        let lo = 0;
        let hi = rowCount - 1;
        let ans = rowCount - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (this.rowOffsets[mid] + this.rowHeights[mid] >= offset) {
                ans = mid;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        return ans;
    }

    lastVisibleRow(endOffset: number, startRow: number): number {
        const rowCount = this.rowOffsets.length;
        if (rowCount === 0) return -1;
        let lo = startRow;
        let hi = rowCount - 1;
        let ans = startRow;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (this.rowOffsets[mid] <= endOffset) {
                ans = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return ans;
    }
    place<TNode extends RuntimeNode>(host: NodeHostAdapter<TNode>, node: TNode, itemIndex: number): void {
        const row = Math.floor(itemIndex / this.layout.columns);
        const col = itemIndex % this.layout.columns;
        const mainPos = this.rowOffsets[row] ?? 0;
        const rowH = this.rowHeights[row] ?? 0;
        const crossPos =
            (this.horizontal ? this.layout.paddingTop : this.layout.paddingLeft) +
            col * (this.layout.itemWidth + this.layout.spacingX);
        const w = this.horizontal ? rowH : this.layout.itemWidth;
        const h = this.horizontal ? this.layout.itemWidth : rowH;
        host.setSize(node, w, h);
        if (this.horizontal) {
            host.setPosition(node, mainPos, -crossPos);
        } else {
            host.setPosition(node, crossPos, -mainPos);
        }
    }
    alignedOffset(index: number, viewportMain: number, align: 'start' | 'center' | 'end'): number {
        const row = Math.floor(index / this.layout.columns);
        const rowStart = this.rowOffsets[row];
        const rowH = this.rowHeights[row];
        let targetOffset = rowStart;
        if (align === 'center') {
            targetOffset = rowStart - (viewportMain - rowH) / 2;
        } else if (align === 'end') {
            targetOffset = rowStart - (viewportMain - rowH);
        }
        return targetOffset;
    }
}

export function indexVirtualItems<T>(
    nextItems: readonly T[],
    source: { keyOf(item: T, index: number): VirtualItemKey },
) {
    const nextKeys = new Array<VirtualItemKey>(nextItems.length);
    const seen = new Set<VirtualItemKey>();
    for (let i = 0; i < nextItems.length; i++) {
        const k = source.keyOf(nextItems[i], i);
        forgeInvariant(
            !seen.has(k),
            'FORGE_VIRTUAL_LIST_DUPLICATE_KEY',
            `Duplicate item key "${String(k)}" at index ${i}`,
        );
        seen.add(k);
        nextKeys[i] = k;
    }
    return { nextKeys, seen };
}
