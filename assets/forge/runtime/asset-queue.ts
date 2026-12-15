import type { AssetLoadPriority, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
import type { CacheRecord, LoadedAssetPayload } from './asset-driver.ts';
import { assetNowMs } from './asset-inspection.ts';

const priorities: readonly AssetLoadPriority[] = ['critical', 'normal', 'background'];

interface Waiter {
    readonly owner: ScopeContract;
    readonly detach: () => void;
    priority: AssetLoadPriority;
}

interface Request {
    readonly id: string;
    readonly record: CacheRecord;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
    readonly listeners: Set<Waiter>;
    readonly counts: Record<AssetLoadPriority, number>;
    priority: AssetLoadPriority;
}

interface Loader {
    load(record: CacheRecord): Promise<LoadedAssetPayload>;
    publish(record: CacheRecord, payload: LoadedAssetPayload): void;
    discard(record: CacheRecord, payload?: LoadedAssetPayload): void;
}

/** 只调度已去重的冷加载。加入和退出请求会调整尚未开始的任务优先级。 */
export class AssetLoadQueue {
    private readonly pending = new Map<string, Request>();
    private readonly lanes: Record<AssetLoadPriority, Set<Request>> = {
        critical: new Set(),
        normal: new Set(),
        background: new Set(),
    };
    private readonly active = new Set<Request>();
    private readonly deadlines = new Set<Request>();
    private timer?: ReturnType<typeof setTimeout>;
    private scheduled = false;

    constructor(
        private readonly limit: number,
        private readonly timeoutMs: number,
        private readonly loader: Loader,
    ) {
        forgeInvariant(
            Number.isSafeInteger(limit) && limit > 0,
            'FORGE_ASSET_CONFIG_INVALID',
            'Invalid concurrent load limit',
        );
        forgeInvariant(
            Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647,
            'FORGE_ASSET_CONFIG_INVALID',
            'loadTimeoutMs must be an integer from 1 to 2147483647',
        );
    }

    get queuedCount() {
        return this.pending.size;
    }
    get runningCount() {
        return this.active.size;
    }

    enqueue(record: CacheRecord, dependencies?: Promise<void>): Promise<void> {
        const { id } = record.key;
        return new Promise<void>((resolve, reject) => {
            const request: Request = {
                id,
                record,
                resolve,
                reject,
                priority: 'background',
                listeners: new Set(),
                counts: { critical: 0, normal: 0, background: 0 },
            };
            this.pending.set(id, request);
            this.deadlines.add(request);
            this.arm();
            if (!dependencies) this.ready(request);
            else
                void dependencies.then(
                    () => this.ready(request),
                    (error) => {
                        if (this.pending.get(id) !== request || this.expireIfDue(request, assetNowMs(), error)) return;
                        this.take(request);
                        this.unwatch(request);
                        reject(error);
                    },
                );
        });
    }

    /** 依赖解析和分派之间可能已超时、取消、重试或提权。只允许最初的请求继续。 */
    admit(record: CacheRecord): AssetLoadPriority | undefined {
        const request = this.pending.get(record.key.id);
        if (request?.record !== record || this.expireIfDue(request, assetNowMs())) return;
        return request.priority;
    }

    // 同一队列使用统一时限，插入顺序即到期顺序。整个缓存只维护一个定时器。
    private arm(): void {
        if (this.timer !== undefined || !this.deadlines.size) return;
        const next = this.deadlines.values().next().value!;
        const remaining = Math.max(1, Math.ceil(next.record.enqueuedAt + this.timeoutMs - assetNowMs()));
        this.timer = setTimeout(() => this.expire(), remaining);
    }

    private unwatch(request: Request): void {
        if (this.deadlines.delete(request) && !this.deadlines.size && this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    private expire(): void {
        this.timer = undefined;
        this.expireDue(this.deadlines);
        this.arm();
    }

    private expireDue(requests: Iterable<Request>): boolean {
        const now = assetNowMs();
        let expired = false;
        for (const request of requests) {
            if (!this.expireIfDue(request, now)) break;
            expired = true;
        }
        return expired;
    }

    // 宿主暂停后，加载回调可能比到期定时器更早恢复。交给驱动和发布结果前也核对同一截止时间。
    private expireIfDue(request: Request, now: number, cause?: unknown): boolean {
        const { record } = request;
        if (record.phase === 'timed-out') return true;
        const elapsedMs = now - record.enqueuedAt;
        if (elapsedMs < this.timeoutMs) return false;
        const running: string[] = [];
        for (const task of this.active) {
            running.push(task.id);
            if (running.length === 16) break;
        }
        record.discardWhenIdle = true;
        this.abort(
            request,
            new ForgeError(
                'FORGE_ASSET_LOAD_TIMEOUT',
                'Timed out loading ' +
                    request.id +
                    ' (' +
                    record.phase +
                    '). Check host callbacks and declare dependencies with AssetBackendDriver.dependencies().',
                {
                    id: request.id,
                    phase: record.phase,
                    elapsedMs,
                    timeoutMs: this.timeoutMs,
                    maxConcurrentLoads: this.limit,
                    running,
                    queuedCount: this.pending.size,
                    dependencies: record.dependencies?.keys.map((key) => key.id) ?? [],
                    ...(cause === undefined ? {} : { cause }),
                },
            ),
        );
        return true;
    }

    private abort(request: Request, error: ForgeError): void {
        this.unwatch(request);
        if (this.active.has(request)) request.record.phase = 'timed-out';
        else this.take(request);
        request.reject(error);
    }

    private ready(request: Request): void {
        if (!this.admit(request.record)) return;
        request.record.phase = 'queued';
        this.lanes[request.priority].add(request);
        this.schedule();
    }

    // 合并本轮请求。驱动同步抛错也只补一次调度，避免递归进入 pump。
    private schedule(): void {
        if (!this.scheduled && this.pending.size && this.active.size < this.limit) {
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
        const waiter: Waiter = {
            owner,
            priority,
            detach: owner.onDispose(() => {
                if (!request.listeners.delete(waiter)) return;
                request.counts[waiter.priority]--;
                if (request.listeners.size === 0) {
                    this.take(request);
                    this.unwatch(request);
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
                } else if (waiter.priority === request.priority && !request.counts[waiter.priority]) {
                    this.updatePriority(request);
                }
            }),
        };
        request.listeners.add(waiter);
        request.counts[priority]++;
        if (priorities.indexOf(priority) < priorities.indexOf(request.priority)) this.updatePriority(request);
    }

    private updatePriority(root: Request): void {
        const changes = [root];
        while (changes.length) {
            const request = changes.pop()!;
            const priority = priorities.find((candidate) => request.counts[candidate])!;
            if (priority === request.priority) continue;
            this.lanes[request.priority].delete(request);
            request.priority = priority;
            if (request.record.phase === 'queued') this.lanes[priority].add(request);
            // 每条依赖边只调整自己的等待者，其他父项或外部调用仍保留独立优先级。
            const group = request.record.dependencies;
            if (!group) continue;
            for (const key of group.keys) {
                const child = this.pending.get(key.id);
                if (!child) continue;
                for (const waiter of child.listeners) {
                    if (waiter.owner !== group.owner || waiter.priority === priority) continue;
                    child.counts[waiter.priority]--;
                    waiter.priority = priority;
                    child.counts[priority]++;
                    changes.push(child);
                }
            }
        }
    }

    private take(request: Request): void {
        this.pending.delete(request.id);
        this.lanes[request.priority].delete(request);
        for (const waiter of request.listeners) waiter.detach();
        request.listeners.clear();
    }

    private pump(): void {
        this.scheduled = false;
        while (this.active.size < this.limit && this.pending.size) {
            const lane = priorities.find((priority) => this.lanes[priority].size);
            if (!lane) break;
            // 等待依赖的父项可能早于子项过期，先让其清理任务撤掉已无调用方的依赖。
            if (this.expireDue(this.pending.values())) {
                this.schedule();
                return;
            }
            const next = this.lanes[lane].values().next().value!;
            this.take(next);
            this.active.add(next);
            next.record.phase = 'loading';
            void this.start(next);
        }
    }

    private async start(request: Request): Promise<void> {
        const { record } = request;
        let payload: LoadedAssetPayload | undefined;
        try {
            payload = await this.loader.load(record);
            const now = assetNowMs();
            if (!this.expireIfDue(request, now)) {
                record.completedAt = now;
                this.loader.publish(record, payload);
                request.resolve();
            }
        } catch (error) {
            if (!this.expireIfDue(request, assetNowMs(), error)) request.reject(error);
        } finally {
            // 超时只结束逻辑等待。底层还在执行时必须保留并发名额和已取得的依赖。
            if (record.phase === 'timed-out') {
                try {
                    this.loader.discard(record, payload);
                } catch (error) {
                    console.error('[Forge] Late asset cleanup failed', error);
                }
            }
            this.unwatch(request);
            this.active.delete(request);
            this.schedule();
        }
    }

    dispose(): void {
        for (const request of this.deadlines)
            this.abort(
                request,
                new ForgeError('FORGE_ASSET_CACHE_DISPOSED', 'Cache closed while loading ' + request.id),
            );
    }
}
