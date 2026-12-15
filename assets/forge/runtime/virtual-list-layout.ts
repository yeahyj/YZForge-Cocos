import { ForgeError, forgeInvariant } from '../core/errors.ts';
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
    forgeInvariant(
        Number.isFinite(cfg.itemWidth) && cfg.itemWidth > 0,
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'itemWidth must be > 0',
    );
    forgeInvariant(
        typeof cfg.itemHeight === 'function' || (Number.isFinite(cfg.itemHeight) && cfg.itemHeight > 0),
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'itemHeight must be > 0 or a sizing function',
    );
    forgeInvariant(
        Number.isInteger(overscanRows) && overscanRows >= 0,
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'overscanRows must be an integer >= 0',
    );
    forgeInvariant(
        [cfg.spacingX, cfg.spacingY, cfg.paddingTop, cfg.paddingLeft, cfg.paddingBottom, cfg.paddingRight].every(
            (n) => n === undefined || Number.isFinite(n),
        ) &&
            cfg.itemWidth + (cfg.spacingX ?? 0) > 0 &&
            (typeof cfg.itemHeight === 'function' || cfg.itemHeight + (cfg.spacingY ?? 0) > 0),
        'FORGE_VIRTUAL_LIST_LAYOUT',
        'Spacing and padding must be finite and row steps must be positive',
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

/** 固定尺寸用公式直接定位。变高列表用线段树，纵向存行高和，横向存各列总高度的最大值。 */
export class VirtualListGeometry<T> {
    /** 主轴上的行数，横向列表中为列数。 */
    rowCount = 0;
    /** 内容沿滚动主轴的总长度。 */
    contentExtent = 0;
    /** 内容沿垂直于滚动方向的总跨度。 */
    crossExtent = 0;

    private readonly horizontal: boolean;
    private readonly startPad: number;
    private readonly spacing: number;
    private readonly fixedMain: number;
    private itemHeights = new Float64Array(0);
    private crossOffsets = new Float64Array(0);
    private tree = new Float64Array(0);
    private leaf = 1;

    /** 使用已校验的方向、列数及单元尺寸建立布局计算器。 */
    constructor(private readonly layout: NormalizedLayout<T>) {
        this.horizontal = layout.direction === 'horizontal';
        this.startPad = this.horizontal ? layout.paddingLeft : layout.paddingTop;
        this.spacing = this.horizontal ? layout.spacingX : layout.spacingY;
        this.fixedMain = this.horizontal
            ? layout.itemWidth
            : typeof layout.itemHeight === 'number'
              ? layout.itemHeight
              : 0;
    }

    /** 只在整体替换数据时测量各项。调整视口无需重新测量。 */
    rebuild(items: readonly T[]): void {
        const {
            columns,
            itemWidth,
            itemHeight,
            paddingTop,
            paddingLeft,
            paddingRight,
            paddingBottom,
            spacingX,
            spacingY,
        } = this.layout;
        const rows = (this.rowCount = Math.ceil(items.length / columns));
        const across = Math.min(columns, items.length);
        const widthCount = this.horizontal ? rows : across;
        const width = paddingLeft + paddingRight + widthCount * itemWidth + Math.max(0, widthCount - 1) * spacingX;
        if (this.horizontal) this.contentExtent = width;
        else this.crossExtent = width;
        if (typeof itemHeight === 'number') {
            const heightCount = this.horizontal ? across : rows;
            const height =
                paddingTop + paddingBottom + heightCount * itemHeight + Math.max(0, heightCount - 1) * spacingY;
            if (this.horizontal) this.crossExtent = height;
            else this.contentExtent = height;
            return;
        }

        this.leaf = 1;
        while (this.leaf < rows) this.leaf *= 2;
        this.tree = new Float64Array(this.leaf * 2);
        this.itemHeights = new Float64Array(items.length);
        if (this.horizontal) this.crossOffsets = new Float64Array(items.length);
        for (let i = 0; i < items.length; i++)
            this.itemHeights[i] = checkedHeight(itemHeight(items[i], i), i, spacingY);
        for (let r = 0; r < rows; r++) this.tree[this.leaf + r] = this.measureRow(r);
        for (let i = this.leaf - 1; i > 0; i--) this.combine(i);
        this.syncHeight();
    }

    private measureRow(row: number): number {
        const { columns, paddingTop, spacingY } = this.layout;
        const start = row * columns;
        const end = Math.min(this.itemHeights.length, start + columns);
        let height = 0;
        for (let i = start; i < end; i++) {
            if (this.horizontal) {
                this.crossOffsets[i] = paddingTop + height;
                height += this.itemHeights[i] + (i + 1 < end ? spacingY : 0);
            } else height = Math.max(height, this.itemHeights[i]);
        }
        // 纵向每个叶子含行尾间距，便于按累计距离查找可见范围。
        return this.horizontal ? height : height + spacingY;
    }

    private combine(i: number): void {
        const a = this.tree[i * 2],
            b = this.tree[i * 2 + 1];
        this.tree[i] = this.horizontal ? Math.max(a, b) : a + b;
    }

    private syncHeight(): void {
        const height = this.layout.paddingTop + this.tree[1] + this.layout.paddingBottom;
        if (this.horizontal) this.crossExtent = height;
        else this.contentExtent = height - (this.rowCount ? this.spacing : 0);
    }

    /** 只重算当前行及其到根的路径，无需搬移后续所有行的偏移。 */
    updateHeight(index: number, item: T): boolean {
        const measure = this.layout.itemHeight;
        if (typeof measure !== 'function') return false;
        const height = checkedHeight(measure(item, index), index, this.layout.spacingY);
        if (height === this.itemHeights[index]) return false;
        this.itemHeights[index] = height;
        const row = Math.floor(index / this.layout.columns);
        const leaf = this.leaf + row;
        this.tree[leaf] = this.measureRow(row);
        for (let i = leaf >> 1; i > 0; i >>= 1) this.combine(i);
        this.syncHeight();
        return true;
    }

    private rowStart(row: number): number {
        if (this.fixedMain) return this.startPad + row * (this.fixedMain + this.spacing);
        let start = this.startPad;
        for (let i = this.leaf + row; i > 1; i >>= 1) if (i & 1) start += this.tree[i - 1];
        return start;
    }

    // 查找完全落在给定距离前的行数。首行保留与视口上沿相接的行，尾行包含与下沿相接的行。
    private locate(distance: number, inclusive: boolean): number {
        if (this.fixedMain) {
            const rows = distance / (this.fixedMain + this.spacing);
            return Math.max(0, Math.min(this.rowCount - 1, inclusive ? Math.floor(rows) : Math.ceil(rows) - 1));
        }
        let i = 1;
        while (i < this.leaf) {
            i *= 2;
            const left = this.tree[i];
            if (inclusive ? left <= distance : left < distance) {
                distance -= left;
                i++;
            }
        }
        return Math.min(this.rowCount - 1, i - this.leaf);
    }

    /** 查找起始滚动偏移所对应的第一行。 */
    firstVisibleRow(offset: number): number {
        return this.rowCount ? this.locate(offset - this.startPad + this.spacing, false) : 0;
    }

    /** 从指定起始行查找给定末端偏移覆盖的最后一行。 */
    lastVisibleRow(endOffset: number, startRow: number): number {
        return this.rowCount ? Math.max(startRow, this.locate(endOffset - this.startPad, true)) : -1;
    }

    /** 求指定数据项的位置及物理尺寸。 */
    itemRect(itemIndex: number) {
        const row = Math.floor(itemIndex / this.layout.columns);
        const col = itemIndex % this.layout.columns;
        const main = this.rowStart(row);
        const width = this.layout.itemWidth;
        const height =
            typeof this.layout.itemHeight === 'number' ? this.layout.itemHeight : this.itemHeights[itemIndex];
        const x = this.horizontal ? main : this.layout.paddingLeft + col * (width + this.layout.spacingX);
        const top = this.crossOffsets[itemIndex] ?? this.layout.paddingTop + col * (height + this.layout.spacingY);
        return { x, y: -(this.horizontal ? top : main), width, height };
    }

    /** 按起点、居中或终点对齐计算定位此项的滚动偏移。 */
    alignedOffset(index: number, viewportMain: number, align: 'start' | 'center' | 'end'): number {
        const start = this.rowStart(Math.floor(index / this.layout.columns));
        const gap = viewportMain - (this.fixedMain || this.itemHeights[index]);
        return start - (align === 'center' ? gap / 2 : align === 'end' ? gap : 0);
    }
}

function checkedHeight(value: number, index: number, spacing: number): number {
    if (!Number.isFinite(value) || value <= 0 || value + spacing <= 0)
        throw new ForgeError('FORGE_VIRTUAL_LIST_LAYOUT', 'Invalid height at index ' + index);
    return value;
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
        if (seen.has(k))
            throw new ForgeError('FORGE_VIRTUAL_LIST_DUPLICATE_KEY', `Duplicate item key "${String(k)}" at index ${i}`);
        seen.add(k);
        nextKeys[i] = k;
    }
    return { nextKeys, seen };
}
