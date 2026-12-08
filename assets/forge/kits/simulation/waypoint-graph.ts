import { forgeInvariant } from '../../core/errors';

export interface Waypoint {
    readonly id: number;
    readonly x: number;
    readonly y: number;
    readonly adjacent: readonly number[];
}

/** Dijkstra on directed Euclidean edges. Equal-cost candidates keep their first predecessor in authored order. */
export class WaypointGraph<T extends Waypoint> {
    private readonly nodes = new Map<number, Readonly<T>>();
    private readonly routes = new Map<string, readonly Readonly<T>[] | undefined>();
    /** Cache the most recently used pairs, including unreachable destinations. Zero disables retention. */
    constructor(
        points: readonly T[],
        private readonly maxCachedRoutes = 64,
    ) {
        forgeInvariant(
            Number.isSafeInteger(maxCachedRoutes) && maxCachedRoutes >= 0,
            'FORGE_WAYPOINT_INVALID',
            'Invalid route cache size',
        );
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
        this.point(from);
        this.point(to);
        const key = from + '/' + to;
        if (this.routes.has(key)) {
            const cached = this.routes.get(key);
            this.routes.delete(key);
            this.routes.set(key, cached);
            return cached;
        }
        const frontier = new Map([[from, 0]]);
        const distances = new Map(frontier);
        const parents = new Map<number, number>();
        while (frontier.size) {
            let nearest = from;
            let minimum = Infinity;
            for (const [id, distance] of frontier) {
                if (distance < minimum) {
                    nearest = id;
                    minimum = distance;
                }
            }
            if (nearest === to) {
                const path = [this.point(to)];
                for (let id = to; id !== from;) {
                    id = parents.get(id)!;
                    path.push(this.point(id));
                }
                return this.remember(key, Object.freeze(path.reverse()));
            }
            frontier.delete(nearest);
            const node = this.point(nearest);
            for (const id of node.adjacent) {
                const next = this.point(id);
                const candidate = minimum + Math.hypot(next.x - node.x, next.y - node.y);
                if (candidate >= (distances.get(id) ?? Infinity)) continue;
                distances.set(id, candidate);
                parents.set(id, nearest);
                frontier.set(id, candidate);
            }
        }
        return this.remember(key, undefined);
    }

    private remember(key: string, path: readonly Readonly<T>[] | undefined) {
        if (this.maxCachedRoutes > 0) {
            if (this.routes.size === this.maxCachedRoutes) this.routes.delete(this.routes.keys().next().value!);
            this.routes.set(key, path);
        }
        return path;
    }
}
