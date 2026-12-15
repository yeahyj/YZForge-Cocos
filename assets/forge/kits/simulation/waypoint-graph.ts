import { forgeInvariant } from '../../core/errors.ts';
import { IndexedMinHeap } from './work-queue.ts';

/** 玩法寻路使用的有向路点，以坐标间直线距离计算边的成本。 */
export interface Waypoint {
    /** 本路点的唯一整数编号。 */
    readonly id: number;
    /** 路点横坐标。 */
    readonly x: number;
    /** 路点纵坐标。 */
    readonly y: number;
    /** 从本点可抵达的相邻路点编号，顺序影响等长路径的选择。 */
    readonly adjacent: readonly number[];
}

interface Visit<T> {
    readonly point: Readonly<T>;
    readonly order: number;
    distance: number;
    parent?: Visit<T>;
    heapIndex: number;
}

/** 从配置路点构建有向图并查找距离最短的路线。 */
export class WaypointGraph<T extends Waypoint> {
    private readonly nodes = new Map<number, Readonly<T>>();
    private readonly routes = new Map<string, readonly Readonly<T>[] | undefined>();
    /** 传入路点与可选路径缓存上限，默认 64 对起终点，传 0 关闭缓存。 */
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
    /** 按编号取得只读路点，缺失时抛 FORGE_WAYPOINT_MISSING。 */
    point(id: number): Readonly<T> {
        const point = this.nodes.get(id);
        forgeInvariant(point, 'FORGE_WAYPOINT_MISSING', 'Missing waypoint ' + id);
        return point;
    }
    /** 返回含起终点的最短路点序列。不可达时返回 undefined。 */
    route(from: number, to: number): readonly Readonly<T>[] | undefined {
        const key = from + '/' + to;
        if (this.routes.has(key)) {
            const cached = this.routes.get(key);
            this.routes.delete(key);
            this.routes.set(key, cached);
            return cached;
        }
        const start: Visit<T> = { point: this.point(from), distance: 0, order: 0, heapIndex: -1 };
        this.point(to);
        // 同距时保持首次发现顺序，降低距离时原地调整堆位置。
        const frontier = new IndexedMinHeap<Visit<T>>((a, b) => a.distance - b.distance || a.order - b.order);
        const visits = new Map([[from, start]]);
        frontier.push(start);
        for (;;) {
            const current = frontier.peek();
            if (!current) return this.remember(key, undefined);
            if (current.point.id === to) {
                const path: Readonly<T>[] = [];
                for (let step: Visit<T> | undefined = current; step; step = step.parent) path.push(step.point);
                return this.remember(key, Object.freeze(path.reverse()));
            }
            frontier.remove(current);
            const node = current.point;
            for (const id of node.adjacent) {
                const point = this.nodes.get(id)!;
                const distance = current.distance + Math.hypot(point.x - node.x, point.y - node.y);
                const known = visits.get(id);
                if (distance >= (known?.distance ?? Infinity)) continue;
                if (known) {
                    known.distance = distance;
                    known.parent = current;
                    frontier.rise(known);
                } else {
                    const next = { point, distance, order: visits.size, parent: current, heapIndex: -1 };
                    visits.set(id, next);
                    frontier.push(next);
                }
            }
        }
    }

    private remember(key: string, path: readonly Readonly<T>[] | undefined) {
        if (this.maxCachedRoutes > 0) {
            if (this.routes.size === this.maxCachedRoutes) this.routes.delete(this.routes.keys().next().value!);
            this.routes.set(key, path);
        }
        return path;
    }
}
