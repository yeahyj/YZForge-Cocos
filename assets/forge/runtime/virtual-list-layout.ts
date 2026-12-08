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
    private rowExtents = new Float64Array(0);
    private itemHeights = new Float64Array(0);
    private crossOffsets = new Float64Array(0);
    contentExtent = 0;
    crossExtent = 0;
    private readonly horizontal: boolean;
    constructor(private readonly layout: NormalizedLayout<T>) {
        this.horizontal = layout.direction === 'horizontal';
    }
    rebuild(items: readonly T[]): void {
        const rowCount = Math.ceil(items.length / this.layout.columns);
        this.rowOffsets = new Float64Array(rowCount);
        this.rowExtents = new Float64Array(rowCount);
        const height = this.layout.itemHeight;
        const variable = typeof height === 'function';
        this.itemHeights = new Float64Array(variable ? items.length : 0);
        this.crossOffsets = new Float64Array(variable && this.horizontal ? items.length : 0);
        const startPad = this.horizontal ? this.layout.paddingLeft : this.layout.paddingTop;
        const endPad = this.horizontal ? this.layout.paddingRight : this.layout.paddingBottom;
        const mainSpacing = this.horizontal ? this.layout.spacingX : this.layout.spacingY;
        const crossStart = this.horizontal ? this.layout.paddingTop : this.layout.paddingLeft;
        const crossEnd = this.horizontal ? this.layout.paddingBottom : this.layout.paddingRight;
        const crossSpacing = this.horizontal ? this.layout.spacingY : this.layout.spacingX;

        let cursor = startPad;
        this.crossExtent = crossStart + crossEnd;
        for (let r = 0; r < rowCount; r++) {
            this.rowOffsets[r] = cursor;
            let maxRowExtent = 0;
            let across = crossStart;
            const baseIdx = r * this.layout.columns;
            const endCol = Math.min(items.length, baseIdx + this.layout.columns);
            for (let idx = baseIdx; idx < endCol; idx++) {
                const h = variable ? height(items[idx], idx) : height;
                if (variable) {
                    this.itemHeights[idx] = h;
                    if (this.horizontal) this.crossOffsets[idx] = across;
                }
                maxRowExtent = Math.max(maxRowExtent, this.horizontal ? this.layout.itemWidth : h);
                across += (this.horizontal ? h : this.layout.itemWidth) + crossSpacing;
            }
            this.crossExtent = Math.max(this.crossExtent, across - crossSpacing + crossEnd);
            this.rowExtents[r] = maxRowExtent;
            cursor += maxRowExtent + (r + 1 < rowCount ? mainSpacing : 0);
        }
        this.contentExtent = rowCount === 0 ? startPad + endPad : cursor + endPad;
    }
    /** Re-measure one changed item; all remaining geometry uses cached heights. */
    updateHeight(index: number, item: T): boolean {
        const measure = this.layout.itemHeight;
        if (typeof measure !== 'function') return false;
        const height = measure(item, index);
        const previous = this.itemHeights[index];
        if (previous === height) return false;
        this.itemHeights[index] = height;
        const row = Math.floor(index / this.layout.columns);
        const end = Math.min(this.itemHeights.length, (row + 1) * this.layout.columns);
        if (this.horizontal) {
            const delta = height - previous;
            for (let i = index + 1; i < end; i++) this.crossOffsets[i] += delta;
            const edge = (i: number) => this.crossOffsets[i] + this.itemHeights[i] + this.layout.paddingBottom;
            const extent = edge(end - 1);
            if (extent >= this.crossExtent) this.crossExtent = extent;
            else if (extent - delta >= this.crossExtent) {
                this.crossExtent = this.layout.paddingTop + this.layout.paddingBottom;
                for (let r = 0; r < this.rowOffsets.length; r++)
                    this.crossExtent = Math.max(
                        this.crossExtent,
                        edge(Math.min((r + 1) * this.layout.columns, this.itemHeights.length) - 1),
                    );
            }
        } else {
            let maxHeight = 0;
            for (let i = row * this.layout.columns; i < end; i++) maxHeight = Math.max(maxHeight, this.itemHeights[i]);
            const delta = maxHeight - this.rowExtents[row];
            if (delta) {
                this.rowExtents[row] = maxHeight;
                for (let i = row + 1; i < this.rowOffsets.length; i++) this.rowOffsets[i] += delta;
                this.contentExtent += delta;
            }
        }
        return true;
    }
    firstVisibleRow(offset: number): number {
        const rowCount = this.rowOffsets.length;
        if (rowCount === 0) return 0;
        let lo = 0;
        let hi = rowCount - 1;
        let ans = rowCount - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (this.rowOffsets[mid] + this.rowExtents[mid] >= offset) {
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
    itemRect(itemIndex: number) {
        const row = Math.floor(itemIndex / this.layout.columns);
        const col = itemIndex % this.layout.columns;
        const main = this.rowOffsets[row];
        const width = this.layout.itemWidth;
        const height =
            typeof this.layout.itemHeight === 'number' ? this.layout.itemHeight : this.itemHeights[itemIndex];
        const x = this.horizontal ? main : this.layout.paddingLeft + col * (width + this.layout.spacingX);
        const top = this.crossOffsets[itemIndex] ?? this.layout.paddingTop + col * (height + this.layout.spacingY);
        return { x, y: -(this.horizontal ? top : main), width, height };
    }
    alignedOffset(index: number, viewportMain: number, align: 'start' | 'center' | 'end'): number {
        const row = Math.floor(index / this.layout.columns);
        const rowStart = this.rowOffsets[row];
        const rowH =
            this.horizontal || typeof this.layout.itemHeight === 'number'
                ? this.rowExtents[row]
                : this.itemHeights[index];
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
