import { forgeInvariant } from '../../core/errors.ts';

interface Point {
    x: number;
    y: number;
    column: number;
    row: number;
    order: number;
}

/** 动态二维点索引。适用于移动单位、拾取物、地块标记等，坐标使用同一世界单位。 */
export class SpatialIndex<Id extends string | number | object> {
    private readonly points = new Map<Id, Point>();
    private readonly columns = new Map<number, Map<number, Set<Id>>>();
    private serial = 0;

    /** 分桶边长建议接近最常用的查询半径。 */
    constructor(readonly cellSize: number) {
        forgeInvariant(
            Number.isFinite(cellSize) && cellSize > 0,
            'FORGE_SPATIAL_CELL_SIZE',
            'Expected positive finite cell size',
        );
    }

    /** 已登记的点数。 */
    get size(): number {
        return this.points.size;
    }

    /** 插入或移动一个点。同一桶内移动时只写入坐标。 */
    set(id: Id, x: number, y: number): void {
        const column = Math.floor(x / this.cellSize),
            row = Math.floor(y / this.cellSize);
        forgeInvariant(
            Number.isSafeInteger(column) && Number.isSafeInteger(row),
            'FORGE_SPATIAL_POSITION',
            'Expected finite coordinates within cell range',
        );
        const previous = this.points.get(id);
        if (previous) {
            previous.x = x;
            previous.y = y;
            if (previous.column === column && previous.row === row) return;
            this.detach(id, previous);
            previous.column = column;
            previous.row = row;
        } else this.points.set(id, { x, y, column, row, order: this.serial++ });
        let rows = this.columns.get(column);
        if (!rows) this.columns.set(column, (rows = new Map()));
        let bucket = rows.get(row);
        if (!bucket) rows.set(row, (bucket = new Set()));
        bucket.add(id);
    }

    private detach(id: Id, point: Point): void {
        const rows = this.columns.get(point.column)!;
        const bucket = rows.get(point.row)!;
        bucket.delete(id);
        if (!bucket.size) rows.delete(point.row);
        if (!rows.size) this.columns.delete(point.column);
    }

    /** 立即移除点并回收空桶。 */
    delete(id: Id): boolean {
        const point = this.points.get(id);
        if (!point) return false;
        this.detach(id, point);
        return this.points.delete(id);
    }

    /** 重置整个索引。 */
    clear(): void {
        this.columns.clear();
        this.points.clear();
        this.serial = 0;
    }

    private visit(
        x: number,
        y: number,
        radius: number,
        accept: (id: Id, point: Point, distance: number) => void,
    ): void {
        forgeInvariant(
            Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius) && radius >= 0,
            'FORGE_SPATIAL_QUERY',
            'Expected finite origin and nonnegative finite radius',
        );
        // 点减圆心可能舍入到半径，反向计算的圆心加半径却落在相邻桶。只放宽候选边界，精筛仍用原半径。
        const extent = radius === 0 ? 0 : radius + Math.max(Number.MIN_VALUE, radius * Number.EPSILON);
        const left = Math.floor((x - extent) / this.cellSize),
            right = Math.floor((x + extent) / this.cellSize);
        const bottom = Math.floor((y - extent) / this.cellSize),
            top = Math.floor((y + extent) / this.cellSize);
        const check = (point: Point, id: Id) => {
            const distance = Math.hypot(point.x - x, point.y - y);
            if (distance <= radius) accept(id, point, distance);
        };
        // 超大查询或稀疏场景以点数为上界，避免遍历空白区域。
        if (
            ![left, right, bottom, top].every(Number.isSafeInteger) ||
            (right - left + 1) * (top - bottom + 1) > this.size
        ) {
            this.points.forEach(check);
            return;
        }
        for (let col = left; col <= right; col++) {
            const rows = this.columns.get(col);
            if (!rows) continue;
            for (let row = bottom; row <= top; row++) {
                const bucket = rows.get(row);
                if (bucket) for (const id of bucket) check(this.points.get(id)!, id);
            }
        }
    }

    /** 圆形范围查询，含边界。可传入复用数组，结果按首次登记顺序排列。 */
    query(x: number, y: number, radius: number, out: Id[] = []): Id[] {
        out.length = 0;
        this.visit(x, y, radius, (id) => out.push(id));
        return out.sort((a, b) => this.points.get(a)!.order - this.points.get(b)!.order);
    }

    /** 查找半径内最近的点。距离相同时优先选择最先登记的点。 */
    nearest(x: number, y: number, radius: number): Id | undefined {
        let closest: Id | undefined,
            best = Infinity,
            order = Infinity;
        this.visit(x, y, radius, (id, p, d) => {
            if (d < best || (d === best && p.order < order)) {
                best = d;
                order = p.order;
                closest = id;
            }
        });
        return closest;
    }
}
