import { forgeInvariant } from '../../core/errors.ts';

export { gridRoute } from '../simulation/grid-route.ts';

/** hex 使用轴坐标 q=x、r=y，棋盘为有限平行四边形。 */
export type GridTopology = 'square' | 'diagonal' | 'hex';
const orthogonal = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
];
const directions = {
    square: orthogonal,
    diagonal: [...orthogonal, [1, -1], [1, 1], [-1, 1], [-1, -1]],
    hex: [
        [1, 0],
        [0, 1],
        [-1, 1],
        [-1, 0],
        [0, -1],
        [1, -1],
    ],
};

/** 零引擎棋盘拓扑。索引按行递增，格子内容由调用方保管。 */
export class BoardGrid {
    /** 格子总数。 */
    readonly size: number;
    private readonly offsets: readonly number[][];

    /** 默认四邻接方格。diagonal 允许八邻接，hex 使用六邻接。 */
    constructor(
        readonly width: number,
        readonly height: number,
        readonly topology: GridTopology = 'square',
    ) {
        this.size = width * height;
        forgeInvariant(
            Number.isSafeInteger(width) &&
                width > 0 &&
                Number.isSafeInteger(height) &&
                height > 0 &&
                Number.isSafeInteger(this.size),
            'FORGE_GRID_SIZE',
            'Expected positive integral board dimensions',
        );
        this.offsets = directions[topology];
    }

    /** 坐标越界或不是整数时返回 -1。 */
    index(x: number, y: number): number {
        return x >= 0 && y >= 0 && x < this.width && y < this.height && Number.isInteger(x) && Number.isInteger(y)
            ? y * this.width + x
            : -1;
    }

    private check(index: number): void {
        forgeInvariant(
            Number.isSafeInteger(index) && index >= 0 && index < this.size,
            'FORGE_GRID_INDEX',
            'Cell outside board: ' + index,
        );
    }

    /** 由一维索引还原格子坐标。 */
    position(index: number): { x: number; y: number } {
        this.check(index);
        return { x: index % this.width, y: Math.floor(index / this.width) };
    }

    /** 空棋盘上两格之间的最少移动步数。 */
    distance(from: number, to: number): number {
        this.check(from);
        this.check(to);
        const dx = (from % this.width) - (to % this.width),
            dy = Math.floor(from / this.width) - Math.floor(to / this.width);
        if (this.topology === 'square') return Math.abs(dx) + Math.abs(dy);
        return Math.max(Math.abs(dx), Math.abs(dy), this.topology === 'hex' ? Math.abs(dx + dy) : 0);
    }

    /** 依固定方向遍历有效邻格，不创建邻格数组。 */
    forEachNeighbor(index: number, visit: (cell: number) => void): void {
        this.check(index);
        const x = index % this.width,
            y = Math.floor(index / this.width);
        for (const [dx, dy] of this.offsets) {
            const next = this.index(x + dx, y + dy);
            if (next !== -1) visit(next);
        }
    }

    /** 广度优先收集连通区域，每格至多判定一次。起点不匹配时返回空数组。 */
    connected(start: number, matches: (cell: number) => boolean): number[] {
        this.check(start);
        if (!matches(start)) return [];
        const seen = new Set([start]),
            result = [start];
        const add = (cell: number) => {
            if (seen.has(cell)) return;
            seen.add(cell);
            if (matches(cell)) result.push(cell);
        };
        for (let i = 0; i < result.length; i++) this.forEachNeighbor(result[i], add);
        return result;
    }
}
