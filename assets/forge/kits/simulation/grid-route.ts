import { forgeInvariant } from '../../core/errors';

/** Shortest 4-neighbour route on a row-major grid. Equal paths prefer east, south, west, north. */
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
    if (!walkable(from) || !walkable(to)) return undefined;
    const parents = new Map<number, number>([[from, from]]);
    const frontier = [from];
    for (let cursor = 0; cursor < frontier.length; cursor++) {
        const cell = frontier[cursor];
        if (cell === to) {
            const result = [to];
            while (result[result.length - 1] !== from) result.push(parents.get(result[result.length - 1])!);
            return Object.freeze(result.reverse());
        }
        const x = cell % width;
        const neighbours = [
            x + 1 < width ? cell + 1 : -1,
            cell + width < size ? cell + width : -1,
            x > 0 ? cell - 1 : -1,
            cell - width,
        ];
        for (const next of neighbours) {
            if (next < 0 || parents.has(next) || !walkable(next)) continue;
            parents.set(next, cell);
            frontier.push(next);
        }
    }
    return undefined;
}
