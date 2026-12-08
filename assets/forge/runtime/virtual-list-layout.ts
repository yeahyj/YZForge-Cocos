import { forgeInvariant } from '../core/errors';
import type { VirtualItemKey, VirtualListLayoutConfig } from '../contracts';
/** 已填充默认值并完成验证的列表布局，供后续几何计算直接读取。 */
interface NormalizedLayout<T> {
    /** 主轴滚动方向，默认竖向。 */
    readonly direction: 'vertical' | 'horizontal';
    /** 竖向时每行的项数，横向时每列的项数。 */
    readonly columns: number;
    /** 单元的物理宽度。 */
    readonly itemWidth: number;
    /** 单元物理高度，支持常量或按数据与索引计算高度。 */
    readonly itemHeight: number | ((item: T, index: number) => number);
    /** 横向相邻单元间距。 */
    readonly spacingX: number;
    /** 纵向相邻单元间距。 */
    readonly spacingY: number;
    /** 内容顶部内边距。 */
    readonly paddingTop: number;
    /** 内容底部内边距。 */
    readonly paddingBottom: number;
    /** 内容左侧内边距。 */
    readonly paddingLeft: number;
    /** 内容右侧内边距。 */
    readonly paddingRight: number;
    /** 可视区域前后额外保留的行数，默认 1。 */
    readonly overscanRows: number;
}

/** 验证单元宽高、列数和预留行，填充间距及内边距的默认值。 */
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

/** 根据列表尺寸配置维护行偏移，支持从滚动位置定位可视行及局部更新行高。 */
export class VirtualListGeometry<T> {
    /** 各行在主轴上的起始偏移。 */
    rowOffsets = new Float64Array(0);
    private rowExtents = new Float64Array(0);
    private itemHeights = new Float64Array(0);
    private crossOffsets = new Float64Array(0);
    /** 内容沿滚动主轴的总长度。 */
    contentExtent = 0;
    /** 内容沿垂直于滚动方向的总跨度。 */
    crossExtent = 0;
    private readonly horizontal: boolean;
    /** 使用已校验的方向、列数及单元尺寸建立布局计算器。 */
    constructor(private readonly layout: NormalizedLayout<T>) {
        this.horizontal = layout.direction === 'horizontal';
    }
    /** 数据整体替换时重新测量全部记录及行偏移。 */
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
    /** 根据新数据重算指定项高度，返回几何尺寸是否发生变化。 */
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
    /** 查找起始滚动偏移所对应的第一行。 */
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

    /** 从指定起始行查找给定末端偏移覆盖的最后一行。 */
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
    /** 求指定数据项的位置及物理尺寸。 */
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
    /** 按起点、居中或终点对齐计算定位此项的滚动偏移。 */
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

/** 按当前数据顺序提取稳定键并检查重复，用于列表局部复用。 */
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
