import type { AssetLease, Disposable, PoolReturnTarget, ScopeContract, ScopeSnapshot, SyncFn } from '../contracts';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors';

let nextScopeId = 0;

/**
 * Pure synchronous deterministic disposal tree.
 *
 * Calling `dispose()` synchronously marks the entire subtree disposed, disposes children
 * in LIFO order, and runs all registered synchronous cleanups in LIFO order within 0 ticks.
 * In-flight async promises never delay `dispose()`; late completions are intercepted so
 * stale UI mutations are skipped and underlying resource leases are returned immediately.
 */
export class Scope implements ScopeContract {
    readonly id = ++nextScopeId;
    readonly label: string;

    private _disposed = false;
    private parent: Scope | null = null;
    private readonly children: Scope[] = [];
    private readonly cleanups = new Set<() => void>();
    private readonly inFlight = new Set<Promise<void>>();

    constructor(label = 'root') {
        this.label = label;
    }

    get disposed(): boolean {
        return this._disposed;
    }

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

    child(label: string): Scope {
        this.assertActive('child');
        const sub = new Scope(`${this.label}/${label}`);
        sub.parent = this;
        this.children.push(sub);
        return sub;
    }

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

    own<D extends Disposable>(resource: D): D {
        forgeInvariant(
            resource !== null && typeof resource === 'object' && typeof resource.dispose === 'function',
            'FORGE_INVALID_DISPOSABLE',
            'Scope.own requires an object with a synchronous dispose() method',
        );
        this.onDispose(() => {
            resource.dispose();
        });
        return resource;
    }

    listen<E = void>(subscribe: (handler: (event: E) => void) => () => void, handler: (event: E) => void): () => void {
        assertSyncFunction(handler, 'Scope.listen');
        this.assertActive('listen');
        let detached = false;
        const rawOff = subscribe((event: E) => {
            if (detached || this._disposed) return;
            assertSyncValue(handler(event), 'Scope.listen handler');
        });
        const unregister = this.onDispose(() => {
            if (detached) return;
            detached = true;
            rawOff();
        });
        return () => {
            if (detached) return;
            detached = true;
            unregister();
            rawOff();
        };
    }

    stopAnimation<R = void>(stopper: SyncFn<R>): () => void {
        assertSyncFunction(stopper, 'Scope.stopAnimation');
        let stopped = false;
        const unregister = this.onDispose(() => {
            if (stopped) return;
            stopped = true;
            assertSyncValue(stopper(), 'Scope.stopAnimation');
        });
        return () => {
            if (stopped) return;
            stopped = true;
            unregister();
            assertSyncValue(stopper(), 'Scope.stopAnimation');
        };
    }

    returnToPool<T>(pool: PoolReturnTarget<T>, item: T): () => void {
        this.assertActive('returnToPool');
        let returned = false;
        const unregister = this.onDispose(() => {
            if (returned) return;
            returned = true;
            pool.release(item);
        });
        return () => {
            if (returned) return;
            returned = true;
            unregister();
            pool.release(item);
        };
    }

    holdLease<T>(lease: AssetLease<T>): AssetLease<T> {
        this.assertActive('holdLease');
        if (lease.released) {
            return lease;
        }
        const unregister = this.onDispose(() => {
            if (!lease.released) {
                lease.release();
            }
        });
        if (!Object.isFrozen(lease)) {
            const origRelease = lease.release.bind(lease);
            (lease as { release: () => void }).release = () => {
                unregister();
                origRelease();
            };
        }
        return lease;
    }

    commit<R = void>(mutation: SyncFn<R>): boolean {
        assertSyncFunction(mutation, 'Scope.commit');
        if (this._disposed) {
            return false;
        }
        assertSyncValue(mutation(), 'Scope.commit');
        return true;
    }

    private collectAncestors(out: Scope[]): void {
        out.push(this);
        if (this.parent !== null) {
            this.parent.collectAncestors(out);
        }
    }

    guardAsync<T>(task: Promise<T>, onLateResolve?: (value: T) => void, label = 'async-task'): Promise<T> {
        // Track settlement up the ancestor chain so parent.whenSettled() observes child in-flight work
        // even after synchronous child removal during dispose().
        const trackers: Scope[] = [];
        this.collectAncestors(trackers);

        let settleBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
            settleBarrier = resolve;
        });
        for (let i = 0; i < trackers.length; i++) {
            trackers[i].inFlight.add(barrier);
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
                        onLateResolve?.(val);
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
                        onLateResolve?.(value);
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

    async whenSettled(): Promise<void> {
        while (this.inFlight.size > 0) {
            await Promise.allSettled(Array.from(this.inFlight));
        }
    }

    private markSubtreeDisposed(): void {
        if (this._disposed) return;
        this._disposed = true;
        for (let i = 0; i < this.children.length; i++) {
            this.children[i].markSubtreeDisposed();
        }
    }

    dispose(): void {
        if (this._disposed) {
            return;
        }
        if (this.parent) {
            const idx = this.parent.children.indexOf(this);
            if (idx >= 0) {
                this.parent.children.splice(idx, 1);
            }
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
        const snapshotChildren = this.children.splice(0, this.children.length);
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

    inspect(): ScopeSnapshot {
        return Object.freeze({
            id: this.id,
            label: this.label,
            disposed: this._disposed,
            cleanupCount: this.cleanups.size,
            inFlightCount: this.inFlightCount,
            children: Object.freeze(this.children.map((child) => child.inspect())),
        });
    }
}

export function createScope(label = 'root'): Scope {
    return new Scope(label);
}
