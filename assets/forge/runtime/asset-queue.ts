import type { AssetLoadPriority, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';

const priorities: readonly AssetLoadPriority[] = ['critical', 'normal', 'background'];

interface Request {
    readonly id: string;
    readonly run: () => Promise<void>;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
    readonly listeners: Set<() => void>;
    readonly counts: Record<AssetLoadPriority, number>;
    priority: AssetLoadPriority;
    waiting: boolean;
}

/** 只调度已去重的冷加载。加入和退出请求会调整尚未开始的任务优先级。 */
export class AssetLoadQueue {
    private readonly pending = new Map<string, Request>();
    private readonly lanes: Record<AssetLoadPriority, Set<Request>> = {
        critical: new Set(),
        normal: new Set(),
        background: new Set(),
    };
    private active = 0;
    private scheduled = false;

    constructor(private readonly limit: number) {
        forgeInvariant(
            Number.isSafeInteger(limit) && limit > 0,
            'FORGE_ASSET_CONFIG_INVALID',
            'Invalid concurrent load limit',
        );
    }

    get queuedCount() {
        return this.pending.size;
    }
    get runningCount() {
        return this.active;
    }

    enqueue(id: string, run: () => Promise<void>, dependencies?: Promise<void>): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const request: Request = {
                id,
                run,
                resolve,
                reject,
                priority: 'background',
                waiting: dependencies !== undefined,
                listeners: new Set(),
                counts: { critical: 0, normal: 0, background: 0 },
            };
            this.pending.set(id, request);
            if (!dependencies) this.ready(request);
            else
                void dependencies.then(
                    () => this.ready(request),
                    (error) => {
                        if (this.pending.get(id) !== request) return;
                        this.take(request);
                        reject(error);
                    },
                );
        });
    }

    private ready(request: Request): void {
        if (this.pending.get(request.id) !== request) return;
        request.waiting = false;
        this.lanes[request.priority].add(request);
        // 先让调用方发布共享任务，并合并本轮同步请求。
        if (!this.scheduled && this.active < this.limit) {
            this.scheduled = true;
            void Promise.resolve().then(() => this.pump());
        }
    }

    join(
        id: string,
        owner: ScopeContract,
        priority: AssetLoadPriority,
        abandon: () => Promise<void> | undefined,
    ): void {
        const request = this.pending.get(id);
        if (!request) return;
        const detach = owner.onDispose(() => {
            if (!request.listeners.delete(detach)) return;
            request.counts[priority]--;
            if (request.listeners.size === 0) {
                this.take(request);
                const cancel = () =>
                    request.reject(new ForgeError('FORGE_SCOPE_DISPOSED', 'No remaining waiters for ' + id));
                try {
                    // 立即让出排队位置，原始等待者仍追踪已进入宿主的依赖，直到迟到资源归还。
                    const cleanup = abandon();
                    if (cleanup) void cleanup.then(cancel, request.reject);
                    else cancel();
                } catch (error) {
                    request.reject(error);
                    throw error;
                }
            } else if (priority === request.priority && !request.counts[priority]) {
                this.move(
                    request,
                    priorities.find((candidate) => request.counts[candidate])!,
                );
            }
        });
        request.listeners.add(detach);
        request.counts[priority]++;
        if (priorities.indexOf(priority) < priorities.indexOf(request.priority)) this.move(request, priority);
    }

    private move(request: Request, priority: AssetLoadPriority): void {
        if (priority === request.priority) return;
        this.lanes[request.priority].delete(request);
        request.priority = priority;
        if (!request.waiting) this.lanes[priority].add(request);
    }

    private take(request: Request): void {
        this.pending.delete(request.id);
        this.lanes[request.priority].delete(request);
        for (const detach of request.listeners) detach();
        request.listeners.clear();
    }

    private pump(): void {
        this.scheduled = false;
        while (this.active < this.limit && this.pending.size) {
            const lane = priorities.find((priority) => this.lanes[priority].size);
            if (!lane) break;
            const next = this.lanes[lane].values().next().value!;
            this.take(next);
            this.active++;
            void this.start(next);
        }
    }

    private async start(request: Request): Promise<void> {
        try {
            await request.run();
            request.resolve();
        } catch (error) {
            request.reject(error);
        } finally {
            this.active--;
            if (this.pending.size && !this.scheduled) this.pump();
        }
    }

    dispose(): void {
        for (const request of this.pending.values()) {
            this.take(request);
            request.reject(new ForgeError('FORGE_ASSET_CACHE_DISPOSED', 'Cache closed before loading ' + request.id));
        }
    }
}
