import { reactiveInspector } from './reactive-inspection.ts';
import type {
    Computed,
    DisallowAsyncEffectReturn,
    EffectCleanup,
    EffectCleanupRegistrar,
    EffectFn,
    EffectHandle,
    NotPromise,
    ReadonlySignal,
    ScopeContract,
    Signal,
    SignalOptions,
    SyncFn,
    SyncUpdater,
} from '../contracts';
import {
    deferDraftEffect,
    hasDraftWrites,
    readSignalDraft,
    stageSignalWrite,
    withCommittedSignals,
} from './signal-draft.ts';
import { ForgeError, assertSyncFunction, assertSyncValue } from './errors.ts';
import {
    activeConsumer,
    beginTracking,
    clearAllDeps,
    type ConsumerNode,
    type DepLink,
    endTracking,
    haveDependenciesChanged,
    linkProducerToConsumer,
    type ProducerNode,
    propagateDirty,
    subscribeToProducer,
    swapActiveConsumer,
    unlinkSubFromProducer,
    untracked,
} from './signal-dependencies.ts';
export { untracked } from './signal-dependencies.ts';

// 每轮计算复用已有依赖，并移除本轮未读取的条件分支。
const STATE_CLEAN = 0;
const STATE_MAYBE_DIRTY = 1;
const STATE_DIRTY = 2;
const MAX_FLUSH_ITERATIONS = 1000;
let batchDepth = 0;
let writeVersion = 0;
let flushing = false;
const queuedEffects: EffectNode[] = [];

function enqueueEffect(effectNode: EffectNode): void {
    if (effectNode.queued || !effectNode.active) return;
    effectNode.queued = true;
    queuedEffects.push(effectNode);
}

function flushEffects(): void {
    if (batchDepth > 0 || flushing) return;
    flushing = true;
    let firstError: unknown;
    let hasError = false;
    let waves = 0;
    try {
        while (queuedEffects.length > 0) {
            if (++waves > MAX_FLUSH_ITERATIONS) {
                for (let i = 0; i < queuedEffects.length; i++) {
                    queuedEffects[i].queued = false;
                }
                queuedEffects.length = 0;
                throw new ForgeError(
                    'FORGE_EFFECT_LOOP',
                    `Reactive effect flush exceeded ${MAX_FLUSH_ITERATIONS} cascading waves (infinite signal write loop)`,
                );
            }
            const end = queuedEffects.length;
            for (let i = 0; i < end; i++) {
                const nextEffect = queuedEffects[i];
                nextEffect.queued = false;
                if (!nextEffect.active || nextEffect.state === STATE_CLEAN) {
                    continue;
                }
                try {
                    nextEffect.runIfNeeded();
                } catch (error) {
                    if (!hasError) {
                        hasError = true;
                        firstError = error;
                    }
                }
            }
            if (queuedEffects.length > end) queuedEffects.copyWithin(0, end);
            queuedEffects.length -= end;
        }
    } finally {
        flushing = false;
    }
    if (hasError) {
        throw firstError;
    }
}

/** 可写信号的内部存储。区分追踪读取、普通读取及事务中的暂存写入。 */
class SignalNode<T> implements ProducerNode {
    version = 0;
    firstSub: DepLink | null = null;
    lastSub: DepLink | null = null;
    private value: T;
    private readonly equals: (a: T, b: T) => boolean;
    constructor(initial: T, options?: SignalOptions<T>) {
        assertSyncValue(initial, 'signal(initial)');
        this.value = initial;
        this.equals = options?.equals ?? Object.is;
    }
    refresh(): void {
        /* Root signal is always up to date. */
    }
    read(): T {
        if (activeConsumer !== null) {
            linkProducerToConsumer(this, activeConsumer);
        }
        return this.peek();
    }
    peek(): T {
        return readSignalDraft(this, this.value);
    }

    write(next: T): void {
        assertSyncValue(next, 'signal.set');
        if (this.equals(this.peek(), next) || stageSignalWrite(this, next)) {
            return;
        }
        this.value = next;
        this.version++;
        writeVersion++;
        batchDepth++;
        try {
            propagateDirty(this, STATE_DIRTY);
        } finally {
            batchDepth--;
        }
        flushEffects();
    }
}

/** 派生信号的内部节点。下游有人观察时订阅变化，空闲时按上游版本延迟校验。 */
class ComputedNode<T> implements ProducerNode, ConsumerNode {
    readonly kind = 'computed' as const;
    version = 0;
    state = STATE_DIRTY;
    firstSub: DepLink | null = null;
    lastSub: DepLink | null = null;
    firstDep: DepLink | null = null;
    lastDep: DepLink | null = null;
    nextDepToReuse: DepLink | null = null;
    trackingPass = 0;
    private value!: T;
    private hasValue = false;
    private computing = false;
    private failure?: { error: unknown };
    private checkedAt = -1;
    private readonly equals: (a: T, b: T) => boolean;

    constructor(
        private readonly compute: SyncFn<T>,
        options?: SignalOptions<T>,
    ) {
        assertSyncFunction(compute, 'computed');
        this.equals = options?.equals ?? Object.is;
    }
    get trackingSubscribers(): boolean {
        return this.firstSub !== null;
    }

    // Cold computeds retain forward edges for lazy version checks. Only live readers
    // need reverse edges from long-lived signals.
    setObserved(observed: boolean): void {
        for (let dep = this.firstDep; dep !== null; dep = dep.nextDep) {
            if (observed) subscribeToProducer(dep);
            else unlinkSubFromProducer(dep);
        }
    }

    notify(incomingState: number): void {
        if (this.state >= incomingState) {
            return;
        }
        const wasClean = this.state === STATE_CLEAN;
        this.state = incomingState;
        if (wasClean) {
            propagateDirty(this, STATE_MAYBE_DIRTY);
        }
    }

    refresh(): void {
        if (this.computing) {
            throw new ForgeError('FORGE_SIGNAL_CYCLE', 'Cycle detected while evaluating computed signal');
        }
        if (this.state === STATE_CLEAN && (this.trackingSubscribers || this.checkedAt === writeVersion)) {
            return;
        }
        if (this.state !== STATE_DIRTY && !haveDependenciesChanged(this)) {
            this.state = STATE_CLEAN;
            this.checkedAt = writeVersion;
            return;
        }

        this.computing = true;
        this.state = STATE_DIRTY;
        const prev = beginTracking(this);
        try {
            const next = assertSyncValue(this.compute(), 'computed');
            if (this.failure || !this.hasValue || !this.equals(this.value, next)) {
                this.value = next;
                this.hasValue = true;
                this.version++;
            }
            this.failure = undefined;
        } catch (error) {
            this.failure = { error };
            this.version++;
        } finally {
            this.state = STATE_CLEAN;
            this.checkedAt = writeVersion;
            this.computing = false;
            endTracking(this, prev);
        }
    }

    read(): T {
        if (hasDraftWrites()) {
            if (activeConsumer) {
                withCommittedSignals(() => this.refresh());
                linkProducerToConsumer(this, activeConsumer);
            }
            if (this.computing) throw new ForgeError('FORGE_SIGNAL_CYCLE', 'Cycle in transaction projection');
            this.computing = true;
            try {
                return untracked(() => assertSyncValue(this.compute(), 'computed'));
            } finally {
                this.computing = false;
            }
        }
        this.refresh();
        if (activeConsumer !== null) {
            linkProducerToConsumer(this, activeConsumer);
        }
        if (this.failure) throw this.failure.error;
        return this.value;
    }

    peek(): T {
        const prev = swapActiveConsumer(null);
        try {
            return this.read();
        } finally {
            swapActiveConsumer(prev);
        }
    }
}

/** 副作用在依赖图与调度队列中的节点，负责执行、清理和解除订阅。 */
class EffectNode implements ConsumerNode, EffectHandle {
    readonly kind = 'effect' as const;
    state = STATE_DIRTY;
    firstDep: DepLink | null = null;
    lastDep: DepLink | null = null;
    nextDepToReuse: DepLink | null = null;
    trackingPass = 0;
    queued = false;
    private _active = true;
    private running = false;
    private cleanups: EffectCleanup[] = [];
    private unregisterFromScope: (() => void) | null = null;

    constructor(
        private readonly fn: (onCleanup: EffectCleanupRegistrar) => unknown,
        scope?: ScopeContract,
    ) {
        assertSyncFunction(fn, 'effect');
        if (scope) {
            this.unregisterFromScope = scope.onDispose(() => this.dispose());
        }
    }
    get active(): boolean {
        return this._active;
    }
    get trackingSubscribers(): boolean {
        return this._active;
    }

    notify(incomingState: number): void {
        if (!this._active) return;
        if (incomingState > this.state) {
            this.state = incomingState;
        }
        if (!this.running) {
            enqueueEffect(this);
        }
    }

    runIfNeeded(): void {
        if (!this._active || this.state === STATE_CLEAN) {
            return;
        }
        if (this.state === STATE_MAYBE_DIRTY && !haveDependenciesChanged(this)) {
            this.state = STATE_CLEAN;
            return;
        }
        this.execute();
    }

    execute(): void {
        if (!this._active) return;
        this.runCleanups();
        if (!this._active) return;
        this.running = true;
        this.state = STATE_CLEAN;
        const prev = beginTracking(this);
        const onCleanup: EffectCleanupRegistrar = <C = void>(cleanup: SyncFn<C>) => {
            assertSyncFunction(cleanup, 'effect onCleanup');
            if (this._active) this.cleanups.push(cleanup);
            else untracked(cleanup);
        };
        try {
            const ret = assertSyncValue(this.fn(onCleanup), 'effect');
            if (typeof ret === 'function') onCleanup(ret as EffectCleanup);
        } finally {
            this.running = false;
            endTracking(this, prev);
        }
        if (this.state !== STATE_CLEAN && this._active) {
            enqueueEffect(this);
        }
    }

    private runCleanups(): void {
        if (this.cleanups.length === 0) return;
        const list = this.cleanups;
        this.cleanups = [];
        let firstError: unknown;
        let hasError = false;
        for (let i = list.length - 1; i >= 0; i--) {
            try {
                untracked(list[i]);
            } catch (error) {
                if (!hasError) {
                    hasError = true;
                    firstError = error;
                }
            }
        }
        if (hasError) {
            throw firstError;
        }
    }

    dispose(): void {
        if (!this._active) return;
        this._active = false;
        this.state = STATE_CLEAN;
        if (this.unregisterFromScope) {
            const off = this.unregisterFromScope;
            this.unregisterFromScope = null;
            off();
        }
        clearAllDeps(this);
        this.runCleanups();
    }
}

function attachReadonlyMethods<T>(reader: () => T, peeker: () => T, getVersion: () => number): ReadonlySignal<T> {
    const fn = (() => reader()) as ReadonlySignal<T>;
    Object.defineProperties(fn, {
        peek: {
            value: peeker,
            enumerable: false,
        },
        version: {
            get: getVersion,
            enumerable: false,
        },
        subscribe: {
            value: <R = void>(listener: SyncFn<R>, scope?: ScopeContract): (() => void) => {
                assertSyncFunction(listener, 'signal.subscribe');
                let initialized = false;
                let lastVersion = -1;
                const handle = effect(() => {
                    if (!initialized && activeConsumer) reactiveInspector?.subscriptions.add(activeConsumer);
                    reader();
                    const v = getVersion();
                    if (!initialized) {
                        initialized = true;
                        lastVersion = v;
                        return;
                    }
                    if (v !== lastVersion) {
                        lastVersion = v;
                        untracked(listener);
                    }
                }, scope);
                return () => handle.dispose();
            },
            enumerable: false,
        },
    });
    return fn;
}

/** 创建可写状态。用 state() 追踪读取、state.peek() 只取当前值、state.set(value) 修改，Store 对外可只暴露只读信号。 */
export function signal<T>(initial: NotPromise<T>, options?: SignalOptions<T>): Signal<T> {
    const node = new SignalNode<T>(initial, options);
    const base = attachReadonlyMethods(
        () => node.read(),
        () => node.peek(),
        () => node.version,
    ) as Signal<T>;

    Object.defineProperties(base, {
        set: {
            value: (next: NotPromise<T>): void => {
                node.write(next);
            },
            enumerable: false,
        },
        update: {
            value: (updater: SyncUpdater<T, T>): void => {
                assertSyncFunction(updater, 'signal.update');
                const current = node.peek();
                const next = assertSyncValue(updater(current), 'signal.update');
                node.write(next);
            },
            enumerable: false,
        },
    });
    return base;
}

/** 创建按需计算的只读信号。例如 `const canBuy = computed(() => gold() >= 50)`，更新金币后读取 `canBuy()` 即可得到新的购买资格。 */
export function computed<T>(compute: SyncFn<T>, options?: SignalOptions<T>): Computed<T> {
    const node = new ComputedNode<T>(compute, options);
    const base = attachReadonlyMethods(
        () => node.read(),
        () => node.peek(),
        () => {
            if (hasDraftWrites()) withCommittedSignals(() => node.refresh());
            else node.refresh();
            return node.version;
        },
    ) as Computed<T>;
    Object.defineProperty(base, 'isComputed', { value: true, enumerable: false });
    return base;
}

/** 同步运行一次回调，之后在所读取的信号变化时重新运行。作用域或句柄释放时停止。事务内创建的副作用在提交后才启动。 */
export function effect<R extends void | EffectCleanup = void>(
    fn: EffectFn<R> & ((onCleanup: EffectCleanupRegistrar) => R & DisallowAsyncEffectReturn<R>),
    scope?: ScopeContract,
): EffectHandle {
    if (scope && scope.disposed) {
        throw new ForgeError('FORGE_SCOPE_DISPOSED', `Cannot create effect on disposed Scope "${scope.label}"`);
    }
    const node = new EffectNode(fn as (onCleanup: EffectCleanupRegistrar) => unknown, scope);
    const start = () => {
        try {
            node.execute();
            flushEffects();
        } catch (error) {
            node.dispose();
            throw error;
        }
    };
    if (!deferDraftEffect(start, () => node.dispose())) start();
    return node;
}

/** 将多次同步信号写入合并，在最外层回调结束后统一通知订阅方。返回回调的结果。 */
export function batch<R>(fn: SyncFn<R>): R {
    assertSyncFunction(fn, 'batch');
    batchDepth++;
    let result!: R;
    try {
        result = assertSyncValue(fn(), 'batch') as R;
    } catch (error) {
        if (--batchDepth === 0) {
            try {
                flushEffects();
            } catch {
                /* Preserve the caller's exception. */
            }
        }
        throw error;
    }
    if (--batchDepth === 0) flushEffects();
    return result;
}
