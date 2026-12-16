import type {
    Computed,
    Disposable,
    ReadonlySignal,
    RedDotAggregateMode,
    RedDotBindOptions,
    RedDotComputeFn,
    RedDotEngineContract,
    RedDotKey,
    ScopeContract,
    Signal,
} from '../contracts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from './errors.ts';
import { deferDraftEffect, withCommittedSignals } from './signal-draft.ts';
import { Scope } from './scope.ts';
import { batch, computed, effect, signal } from './signals.ts';
/** 红点引擎更新界面所需的宿主能力，可在纯逻辑测试中替换。 */
export interface RedDotHost<TNode> {
    /** 判断节点是否已被销毁。 */
    isDestroyed(node: TNode): boolean;
    /** 切换徽标节点的可见性。 */
    setActive(node: TNode, active: boolean): void;
    /** 更新数字徽标的文字。 */
    setLabelText(node: TNode, text: string): void;
}

type RedDotBinding =
    | { kind: 'leaf'; count: Signal<number> }
    | { kind: 'signal'; source: ReadonlySignal<number | boolean> }
    | { kind: 'group'; children: readonly RedDotSlot[]; aggregator: RedDotAggregateMode | RedDotComputeFn };

type Registration = RedDotBinding & { detach: () => void };

/** 槽位稳定，计数来源与注册状态共用同一个事务信号。 */
interface RedDotSlot {
    readonly id: string;
    readonly registration: Signal<Registration | null>;
    readonly computedOut: Computed<number>;
}

const onCommit = () => {};

function normalizeCount(raw: number | boolean): number {
    if (typeof raw === 'boolean') {
        return raw ? 1 : 0;
    }
    forgeInvariant(
        typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0,
        'FORGE_REDDOT_COUNT_INVALID',
        `Red-dot count must be a non-negative safe integer, received ${String(raw)}`,
    );
    return raw;
}

/** 把叶子计数或业务信号汇总为红点树，并随界面作用域绑定徽标。 */
export class RedDotEngine<TNode = object> implements RedDotEngineContract<TNode> {
    private readonly rootScope = new Scope('red-dot-engine');
    private readonly slots = new Map<string, RedDotSlot>();
    private disposed = false;

    /** 可传宿主节点操作以支持 bindNode，纯逻辑计数也可单独使用。 */
    constructor(private readonly host?: RedDotHost<TNode>) {}

    private ensureSlot(id: string): RedDotSlot {
        forgeInvariant(
            typeof id === 'string' && id.trim().length > 0,
            'FORGE_REDDOT_KEY_INVALID',
            'RedDotKey id required',
        );
        const slot = this.slots.get(id);
        if (slot) return slot;

        const registration = signal<Registration | null>(null);
        const createdSlot: RedDotSlot = {
            id,
            registration,
            computedOut: computed<number>(() => {
                const current = registration();
                if (!current) return 0;
                if (current.kind === 'signal') return normalizeCount(current.source());
                if (current.kind === 'leaf') return current.count();
                const agg = current.aggregator;
                if (typeof agg === 'function') {
                    const counts = current.children.map((child) => child.computedOut());
                    const val = assertSyncValue(agg(counts), 'RedDot compute');
                    return normalizeCount(val);
                }
                let total = 0;
                for (const child of current.children) {
                    const count = child.computedOut();
                    if (agg === 'any') {
                        if (count > 0) return 1;
                    } else if (agg === 'max') total = Math.max(total, count);
                    else total = Math.min(Number.MAX_SAFE_INTEGER, total + count);
                }
                return total;
            }),
        };

        this.slots.set(id, createdSlot);
        return createdSlot;
    }

    private hasPath(start: RedDotSlot, target: RedDotSlot, visited: Set<RedDotSlot>): boolean {
        if (start === target) return true;
        if (visited.has(start)) return false;
        visited.add(start);
        const current = start.registration.peek();
        if (current?.kind !== 'group') return false;
        for (const child of current.children) {
            if (this.hasPath(child, target, visited)) return true;
        }
        return false;
    }

    private assertAvailableForRegistration(key: RedDotKey, owner?: ScopeContract): RedDotSlot {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        forgeInvariant(
            !owner?.disposed,
            'FORGE_SCOPE_DISPOSED',
            `Cannot register red-dot "${key.id}" on disposed Scope`,
        );
        const slot = this.ensureSlot(key.id);
        const current = slot.registration.peek();
        forgeInvariant(
            !current,
            'FORGE_REDDOT_DUPLICATE',
            `Red-dot node "${key.id}" is already defined as ${current?.kind}`,
        );
        return slot;
    }

    private resetSlot(slot: RedDotSlot): void {
        const current = slot.registration.peek();
        if (!current) return;
        current.detach();
        slot.registration.set(null);
        // 作用域和注销句柄不可复活。提交时使用最终登记，回滚时也要清掉旧来源。
        deferDraftEffect(onCommit, () => withCommittedSignals(() => slot.registration.set(null)));
    }

    private registerSlot(slot: RedDotSlot, owner: ScopeContract | undefined, binding: RedDotBinding): Disposable {
        const release = () => {
            if (slot.registration.peek() === registration) this.resetSlot(slot);
        };
        const detach = (owner ?? this.rootScope).onDispose(release);
        const registration = { ...binding, detach };
        deferDraftEffect(onCommit, detach);
        try {
            slot.registration.set(registration);
        } catch (error) {
            release();
            throw error;
        }
        return Object.freeze({ dispose: release });
    }

    /** 定义可手动更新的叶子节点，返回句柄用于注销。 */
    defineLeaf(key: RedDotKey, initialCount = 0, owner?: ScopeContract): Disposable {
        const count = normalizeCount(initialCount);
        const slot = this.assertAvailableForRegistration(key, owner);
        return this.registerSlot(slot, owner, { kind: 'leaf', count: signal(count) });
    }

    /** 让红点跟随数值或布尔信号，返回句柄用于解除关联。 */
    bindSignal(key: RedDotKey, source: ReadonlySignal<number | boolean>, owner?: ScopeContract): Disposable {
        const slot = this.assertAvailableForRegistration(key, owner);
        return this.registerSlot(slot, owner, { kind: 'signal', source });
    }

    /** 定义一组子红点的汇总方式，可选预置规则或同步计算函数。 */
    defineGroup(
        key: RedDotKey,
        children: readonly RedDotKey[],
        mode: RedDotAggregateMode | RedDotComputeFn = 'sum',
        owner?: ScopeContract,
    ): Disposable {
        if (typeof mode === 'function') {
            assertSyncFunction(mode, 'RedDot defineGroup compute');
        } else {
            forgeInvariant(
                mode === 'sum' || mode === 'any' || mode === 'max',
                'FORGE_REDDOT_MODE_INVALID',
                `Invalid RedDot aggregate mode "${String(mode)}"`,
            );
        }

        const slot = this.assertAvailableForRegistration(key, owner);
        const childSlots = Array.from(new Set(children.map((c) => c.id)), (id) => this.ensureSlot(id));
        const visited = new Set<RedDotSlot>();
        for (const child of childSlots) {
            forgeInvariant(
                !this.hasPath(child, slot, visited),
                'FORGE_REDDOT_CYCLE',
                `Cycle detected in RedDot DAG when linking "${key.id}" -> "${child.id}"`,
            );
        }

        return this.registerSlot(slot, owner, { kind: 'group', children: childSlots, aggregator: mode });
    }

    /** 更新已定义叶子节点的提醒数量。 */
    setCount(key: RedDotKey, count: number): void {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        const validCount = normalizeCount(count);
        const current = this.slots.get(key.id)?.registration.peek();
        forgeInvariant(
            current?.kind === 'leaf',
            'FORGE_REDDOT_NOT_LEAF',
            `Cannot call setCount on "${key.id}": must be registered via defineLeaf()`,
        );
        current.count.set(validCount);
    }

    /** 读取指定红点当前的数量。 */
    getCount(key: RedDotKey): number {
        const slot = this.slots.get(key.id);
        return slot ? slot.computedOut.peek() : 0;
    }

    /** 取得红点计数的只读信号，适合 ViewModel 订阅。 */
    signalOf(key: RedDotKey): ReadonlySignal<number> {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        return this.ensureSlot(key.id).computedOut;
    }

    /** 把计数绑定到徽标节点，返回解绑函数。owner 释放时自动解绑。 */
    bindNode(
        key: RedDotKey,
        badgeNode: TNode,
        owner: ScopeContract,
        options: RedDotBindOptions<TNode> = {},
    ): () => void {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot bind red-dot node on disposed Scope');
        forgeInvariant(this.host !== undefined, 'FORGE_REDDOT_NO_HOST', 'bindNode() requires a red-dot host');

        const host = this.host;
        const sig = this.signalOf(key);
        const display = options.display ?? (options.labelNode ? 'count' : 'dot');
        const maxDisplay = Math.max(1, options.maxDisplayCount ?? 99);
        const bindScope = this.rootScope.child(`reddot-ui:${key.id}`);
        bindScope.onDispose(owner.onDispose(() => bindScope.dispose()));

        try {
            effect(() => {
                const count = sig();
                if (host.isDestroyed(badgeNode)) return;
                if (count <= 0) {
                    host.setActive(badgeNode, false);
                    return;
                }
                host.setActive(badgeNode, true);
                if (display === 'count') {
                    const text = count > maxDisplay ? `${maxDisplay}+` : String(count);
                    const targetLabel = options.labelNode ?? badgeNode;
                    if (!host.isDestroyed(targetLabel)) {
                        host.setLabelText(targetLabel, text);
                    }
                }
            }, bindScope);
        } catch (error) {
            bindScope.dispose();
            throw error;
        }
        return () => bindScope.dispose();
    }

    /** 读取红点槽位总数、已配置节点数和引擎释放状态。 */
    inspect(): { readonly slotCount: number; readonly activeCount: number; readonly disposed: boolean } {
        let activeCount = 0;
        for (const slot of this.slots.values()) {
            if (slot.registration.peek()) activeCount++;
        }
        return Object.freeze({
            slotCount: this.slots.size,
            activeCount,
            disposed: this.disposed,
        });
    }

    /** 移除已注册的红点及相关监听。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        batch(() => {
            try {
                this.rootScope.dispose();
            } finally {
                // 业务 Scope 可能比红点引擎长寿。外部持有的信号也必须断开来源并归零。
                for (const slot of this.slots.values()) {
                    this.resetSlot(slot);
                }
                this.slots.clear();
            }
        });
    }
}
