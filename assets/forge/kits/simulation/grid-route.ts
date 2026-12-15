import { forgeInvariant } from '../../core/errors.ts';

/** 在按行编号的矩形网格上找四方向最短路。返回含起终点的索引数组，不通时返回 undefined。等长候选依次向东、南、西、北搜索。 */
export function gridRoute(
    width: number,
    height: number,
    from: number,
    to: number,
    walkable: (index: number) => boolean,
): readonly number[] | undefined {
    const size = width * height;
    forgeInvariant(
        Number.isSafeInteger(width) &&
            Number.isSafeInteger(height) &&
            width > 0 &&
            height > 0 &&
            Number.isSafeInteger(size) &&
            size <= 2147483647 &&
            [from, to].every((index) => Number.isSafeInteger(index) && index >= 0 && index < size),
        'FORGE_GRID_BOUNDS',
        'Grid dimensions and route endpoints must be valid',
    );
    if (!walkable(from)) return undefined;
    if (from === to) return Object.freeze([from]);
    if (!walkable(to)) return undefined;
    const parents = new Map<number, number>([[from, from]]);
    const frontier = [from];
    const visit = (cell: number, next: number) => {
        if (parents.has(next)) return;
        // 不可走的格子也标记为已访问，避免从多个方向重复查询同一障碍。
        parents.set(next, cell);
        if (next === to || walkable(next)) frontier.push(next);
    };
    for (let cursor = 0; cursor < frontier.length; cursor++) {
        const cell = frontier[cursor];
        if (cell === to) {
            const result = [to];
            while (result[result.length - 1] !== from) result.push(parents.get(result[result.length - 1])!);
            return Object.freeze(result.reverse());
        }
        const x = cell % width;
        if (x + 1 < width) visit(cell, cell + 1);
        if (cell + width < size) visit(cell, cell + width);
        if (x > 0) visit(cell, cell - 1);
        if (cell >= width) visit(cell, cell - width);
    }
    return undefined;
}
