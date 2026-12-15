import type { Disposable, ScopeContract, ScopeSnapshot, SyncDisposable, SyncFn } from './contracts-lifecycle';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors.ts';

let nextScopeId = 0;

/** 管理一次窗口、玩法或游戏会话的生命周期。子作用域和清理回调按登记的逆序同步释放。 */
export class Scope implements ScopeContract {
    /** 当前作用域的实例编号。 */
    readonly id = ++nextScopeId;
    /** 调试用名称，例如 shop 或 battle。 */
    readonly label: string;

    private _disposed = false;
    private parent: Scope | null = null;
    private readonly children = new Set<Scope>();
    private readonly cleanups = new Set<() => void>();
    private readonly inFlight = new Set<Promise<void>>();

    /** 创建独立的根作用域，可用 label 在诊断中定位。需要随父级销毁时调用 parent.child。 */
    constructor(label = 'root') {
        this.label = label;
    }

    /** 开始销毁后即为 true，可据此拦截迟到的回调。 */
    get disposed(): boolean {
        return this._disposed;
    }

    /** 仍在等待完成的异步操作数量。 */
    get inFlightCount(): number {
        return this.inFlight.size;
    }

    private assertActive(operation: string): void {
        forgeInvariant(
            !this._disposed,
            'FORGE_SCOPE_DISPOSED',
            `Cannot call ${operation} on disposed Scope "${this.label}"`,
            { scopeId: this.id, label: this.label },
        );
    }

    /** 创建随当前作用域一同销毁的子作用域，label 用于诊断。 */
    child(label: string): Scope {
        this.assertActive('child');
        const sub = new Scope(`${this.label}/${label}`);
        sub.parent = this;
        this.children.add(sub);
        return sub;
    }

    /** 登记同步清理函数，返回的函数可撤销这次登记。 */
    onDispose<R = void>(cleanup: SyncFn<R>): () => void {
        assertSyncFunction(cleanup, 'Scope.onDispose');
        this.assertActive('onDispose');
        const wrapped = () => {
            assertSyncValue(cleanup(), 'Scope.onDispose cleanup');
        };
        this.cleanups.add(wrapped);
        return () => {
            this.cleanups.delete(wrapped);
        };
    }

    /** 托管同步资源并返回原对象。作用域已关闭时先归还迟到的资源，再拒绝托管。 */
    own<D extends Disposable>(resource: SyncDisposable<D>): D {
        forgeInvariant(
            resource !== null && typeof resource === 'object' && typeof resource.dispose === 'function',
            'FORGE_INVALID_DISPOSABLE',
            'Scope.own requires an object with a synchronous dispose() method',
        );
        assertSyncFunction(resource.dispose, 'Scope.own');
        if (this._disposed) {
            // own(register(...)) 的实参已执行，必须撤销这次登记。
            assertSyncValue(resource.dispose(), 'Scope.own late cleanup');
            this.assertActive('own');
        }
        this.onDispose(() => resource.dispose());
        return resource;
    }

    /** 传入会返回解绑函数的事件订阅器和处理函数，作用域销毁时自动解绑。 */
    listen<E = void>(subscribe: (handler: (event: E) => void) => () => void, handler: (event: E) => void): () => void {
        assertSyncFunction(handler, 'Scope.listen');
        this.assertActive('listen');
        let detached = false;
        const rawOff = subscribe((event: E) => {
            if (detached || this._disposed) return;
            assertSyncValue(handler(event), 'Scope.listen handler');
        });
        let unregister = () => {};
        const detach = () => {
            if (detached) return;
            detached = true;
            unregister();
            assertSyncValue(rawOff(), 'Scope.listen detach');
        };
        // 订阅器可以立即回放当前值，首个回调可能已关闭本作用域。
        if (this._disposed) detach();
        else unregister = this.onDispose(detach);
        return detach;
    }

    /** 仍存活时同步执行 mutation 并返回 true，已经销毁时返回 false。 */
    commit<R = void>(mutation: SyncFn<R>): boolean {
        assertSyncFunction(mutation, 'Scope.commit');
        if (this._disposed) {
            return false;
        }
        assertSyncValue(mutation(), 'Scope.commit');
        return true;
    }

    /** 跟踪已启动的 Promise 直至底层任务结束。成功结果若到达得太晚，先交给 onLateResolve 回收，再以 FORGE_SCOPE_DISPOSED 拒绝。底层失败会传回原异常。 */
    guardAsync<T>(task: Promise<T>, onLateResolve?: (value: T) => void, label = 'async-task'): Promise<T> {
        // 即使子作用域同步脱离父级，父级仍须等在途任务回收完毕。
        const trackers: Scope[] = [this];

        let settleBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
            settleBarrier = resolve;
        });
        this.inFlight.add(barrier);
        for (let owner = this.parent; owner; owner = owner.parent) {
            trackers.push(owner);
            owner.inFlight.add(barrier);
        }
        const clearBarrier = () => {
            for (let i = 0; i < trackers.length; i++) {
                trackers[i].inFlight.delete(barrier);
            }
            settleBarrier();
        };

        if (this._disposed) {
            void task.then(
                (val) => {
                    try {
                        assertSyncValue(onLateResolve?.(val), 'Scope.guardAsync onLateResolve');
                    } catch (error) {
                        // 调用方先前已收到拒绝，迟到的回收异常只能单独上报。
                        console.error(`[Forge] Late cleanup failed for "${this.label}/${label}"`, error);
                    } finally {
                        clearBarrier();
                    }
                },
                () => {
                    clearBarrier();
                },
            );
            return Promise.reject(
                new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${this.label}" disposed before "${label}" started`, {
                    scopeId: this.id,
                    task: label,
                }),
            );
        }

        return task.then(
            (value) => {
                if (this._disposed) {
                    try {
                        assertSyncValue(onLateResolve?.(value), 'Scope.guardAsync onLateResolve');
                    } finally {
                        clearBarrier();
                    }
                    throw new ForgeError(
                        'FORGE_SCOPE_DISPOSED',
                        `Scope "${this.label}" disposed while "${label}" was in flight`,
                        { scopeId: this.id, task: label },
                    );
                }
                clearBarrier();
                return value;
            },
            (error) => {
                clearBarrier();
                throw error;
            },
        );
    }

    /** 等待本作用域跟踪的异步操作结束，适用于测试及退出流程。 */
    async whenSettled(): Promise<void> {
        while (this.inFlight.size > 0) {
            await Promise.allSettled(Array.from(this.inFlight));
        }
    }

    private markSubtreeDisposed(): void {
        if (this._disposed) return;
        this._disposed = true;
        for (const child of this.children) child.markSubtreeDisposed();
    }

    /** 同步释放子树及已登记的清理。需要等异步任务收尾时再调用 whenSettled。 */
    dispose(): void {
        if (this._disposed) {
            return;
        }
        if (this.parent) {
            this.parent.children.delete(this);
            this.parent = null;
        }

        this.markSubtreeDisposed();
        const failures: unknown[] = [];
        this.disposeInternal(failures);

        if (failures.length > 0) {
            throw new ForgeError(
                'FORGE_SCOPE_DISPOSE_FAILED',
                `Scope "${this.label}" encountered ${failures.length} error(s) during synchronous dispose`,
                { scopeId: this.id, failures },
            );
        }
    }

    private disposeInternal(failures: unknown[]): void {
        const snapshotChildren = Array.from(this.children);
        this.children.clear();
        for (let i = snapshotChildren.length - 1; i >= 0; i--) {
            const child = snapshotChildren[i];
            child.parent = null;
            child.disposeInternal(failures);
        }

        const snapshotCleanups = Array.from(this.cleanups);
        this.cleanups.clear();
        for (let i = snapshotCleanups.length - 1; i >= 0; i--) {
            try {
                snapshotCleanups[i]();
            } catch (error) {
                failures.push(error);
            }
        }
    }

    /** 读取子作用域、清理函数和在途任务的诊断快照。 */
    inspect(): ScopeSnapshot {
        return Object.freeze({
            id: this.id,
            label: this.label,
            disposed: this._disposed,
            cleanupCount: this.cleanups.size,
            inFlightCount: this.inFlightCount,
            children: Object.freeze(Array.from(this.children, (child) => child.inspect())),
        });
    }
}

/**
 * 创建独立的根作用域。窗口内部通常直接使用现有 session.scope。结束根会话时调用 dispose。
 *
 * @example
 * ```ts
 * import { createScope, effect, signal } from '@forge/core';
 *
 * const screen = createScope('shop');
 * const coins = signal(10);
 * effect(() => console.log(coins()), screen); // 打开时输出 10
 * coins.set(20); // 订阅收到 20
 * screen.dispose(); // 后续更新不再触发这个订阅
 * ```
 */
export function createScope(label = 'root'): Scope {
    return new Scope(label);
}

/** 同步通知集合。订阅方和发布方均可解除登记，单个回调失败后继续通知其余存活的订阅方。 */
export class ScopedListeners<Args extends unknown[]> {
    private readonly entries = new Set<{
        scope?: ScopeContract;
        callback: (...args: Args) => void;
        detach: () => void;
    }>();

    /** 最后一个订阅解除时执行 onEmpty。指定 onError 时逐个报告监听异常。 */
    constructor(
        private readonly onEmpty?: () => void,
        private readonly onError?: (error: unknown, ...args: Args) => void,
    ) {}

    /** 当前仍在登记的回调数量。 */
    get size(): number {
        return this.entries.size;
    }

    /** 登记同步监听，可通过返回值提前解绑。 */
    subscribe(callback: (...args: Args) => void, scope?: ScopeContract): () => void {
        assertSyncFunction(callback, 'scoped listener');
        const detach = () => {
            if (!this.entries.delete(entry)) return;
            unregister?.();
            if (!this.entries.size) this.onEmpty?.();
        };
        const entry = { scope, callback, detach };
        const unregister = scope?.onDispose(detach);
        this.entries.add(entry);
        return detach;
    }

    /** 仅通知本轮开始前已登记且仍然有效的订阅。没有错误处理器时最后抛出首个异常。 */
    emit(...args: Args): void {
        let failure: { error: unknown } | undefined;
        for (const entry of Array.from(this.entries)) {
            if (entry.scope?.disposed || !this.entries.has(entry)) continue;
            try {
                assertSyncValue(entry.callback(...args), 'scoped listener');
            } catch (error) {
                if (!this.onError) {
                    failure ??= { error };
                    continue;
                }
                try {
                    assertSyncValue(this.onError(error, ...args), 'scoped listener error handler');
                } catch (reportError) {
                    console.error('[Forge] Listener error reporting failed', reportError);
                }
            }
        }
        if (failure) throw failure.error;
    }

    /** 解除所有登记，包括挂在外部 Scope 上的清理。 */
    clear(): void {
        for (const entry of this.entries) entry.detach();
    }
}
