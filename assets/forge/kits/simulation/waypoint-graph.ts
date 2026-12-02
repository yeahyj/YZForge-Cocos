import { forgeInvariant } from '../../core/errors';

export interface Waypoint {
    readonly id: number;
    readonly x: number;
    readonly y: number;
    readonly adjacent: readonly number[];
}

/** Directed, ordered waypoints. An explicit edge to the destination terminates that adjacency list.
 * Equal length routes keep the last discovered path, matching ordered authoring tools. */
export class WaypointGraph<T extends Waypoint> {
    private readonly nodes = new Map<number, Readonly<T>>();
    private readonly routes = new Map<string, readonly Readonly<T>[]>();
    constructor(points: readonly T[]) {
        for (const point of points) {
            forgeInvariant(
                Number.isSafeInteger(point.id) &&
                    !this.nodes.has(point.id) &&
                    Number.isFinite(point.x) &&
                    Number.isFinite(point.y),
                'FORGE_WAYPOINT_INVALID',
                'Waypoints must have unique IDs and finite coordinates',
            );
            this.nodes.set(point.id, Object.freeze({ ...point, adjacent: Object.freeze([...point.adjacent]) }));
        }
        for (const point of this.nodes.values())
            forgeInvariant(
                new Set(point.adjacent).size === point.adjacent.length &&
                    point.adjacent.every((id) => id !== point.id && this.nodes.has(id)),
                'FORGE_WAYPOINT_EDGE',
                'Invalid waypoint edge',
            );
    }
    point(id: number): Readonly<T> {
        const point = this.nodes.get(id);
        forgeInvariant(point, 'FORGE_WAYPOINT_MISSING', 'Missing waypoint ' + id);
        return point;
    }
    route(from: number, to: number): readonly Readonly<T>[] | undefined {
        const source = this.point(from),
            end = this.point(to),
            key = from + '/' + to;
        const cached = this.routes.get(key);
        if (cached) return cached;
        let best: Readonly<T>[] | undefined,
            minimum = Infinity,
            visits = 0;
        const active = new Set<number>(),
            path: Readonly<T>[] = [];
        const visit = (node: Readonly<T>, distance: number) => {
            forgeInvariant(++visits <= 100000, 'FORGE_WAYPOINT_COMPLEXITY', 'Waypoint search limit exceeded');
            active.add(node.id);
            path.push(node);
            for (const id of node.adjacent) {
                const next = this.point(id),
                    length = distance + Math.hypot(next.x - node.x, next.y - node.y);
                if (id === to) {
                    if (length <= minimum) {
                        minimum = length;
                        best = [...path, end];
                    }
                    break;
                }
                if (length <= minimum && !active.has(id) && next.adjacent.length) visit(next, length);
            }
            path.pop();
            active.delete(node.id);
        };
        if (from === to) best = [source];
        else visit(source, 0);
        if (!best) return undefined;
        const result = Object.freeze(best);
        this.routes.set(key, result);
        return result;
    }
}
