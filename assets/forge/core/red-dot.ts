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
import { assertSyncFunction, assertSyncValue, forgeInvariant } from './errors';
import { Scope } from './scope';
import { batch, computed, effect, signal } from './signals';
/** 红点引擎更新界面所需的宿主能力，可在纯逻辑测试中替换。 */
export interface RedDotHost<TNode> {
    /** 判断节点是否已被销毁。 */
    isDestroyed(node: TNode): boolean;
    /** 切换徽标节点的可见性。 */
    setActive(node: TNode, active: boolean): void;
    /** 更新数字徽标的文字。 */
    setLabelText(node: TNode, text: string): void;
}

/** 红点引擎内部的节点记录，保存计数来源、依赖与注销关系。 */
interface RedDotSlot {
    /** 红点标识。 */
    readonly id: string;
    /** 记录当前是叶子、汇总还是尚待配置的节点。 */
    kind: 'unconfigured' | 'leaf' | 'signal' | 'group';
    /** 本节点对外暴露的数值来源。 */
    source?: ReadonlySignal<number | boolean>;
    /** 叶子节点可写的计数信号。 */
    readonly leafSignal: Signal<number>;
    /** 驱动当前有效状态刷新的信号。 */
    readonly activeFlag: Signal<boolean>;
    /** 该汇总节点依赖的子节点键。 */
    childIds: readonly string[];
    /** 将子计数合并成父计数的同步函数。 */
    aggregator: RedDotAggregateMode | RedDotComputeFn;
    /** 发布最终计数的派生信号。 */
    readonly computedOut: Computed<number>;
    /** 移除当前登记时使用的清理函数。 */
    detachRegistration: (() => void) | null;
}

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

        const leafSignal = signal<number>(0);
        const activeFlag = signal<boolean>(false);

        const createdSlot: RedDotSlot = {
            id,
            kind: 'unconfigured',
            leafSignal,
            activeFlag,
            childIds: [],
            aggregator: 'sum',
            computedOut: computed<number>(() => {
                if (!createdSlot.activeFlag()) {
                    return 0;
                }
                if (createdSlot.source) return normalizeCount(createdSlot.source());
                if (createdSlot.kind === 'leaf') {
                    return createdSlot.leafSignal();
                }
                if (createdSlot.kind === 'group') {
                    const counts = createdSlot.childIds.map((cid) => this.ensureSlot(cid).computedOut());
                    const agg = createdSlot.aggregator;
                    if (typeof agg === 'function') {
                        const val = assertSyncValue(agg(counts), 'RedDot compute');
                        return normalizeCount(val);
                    }
                    if (agg === 'any') {
                        return counts.some((c) => c > 0) ? 1 : 0;
                    }
                    if (agg === 'max') {
                        let m = 0;
                        for (let i = 0; i < counts.length; i++) {
                            if (counts[i] > m) m = counts[i];
                        }
                        return m;
                    }
                    // Default `'sum'` with safe integer saturation
                    let sum = 0;
                    for (let i = 0; i < counts.length; i++) {
                        sum = Math.min(Number.MAX_SAFE_INTEGER, sum + counts[i]);
                    }
                    return sum;
                }
                return 0;
            }),
            detachRegistration: null,
        };

        this.slots.set(id, createdSlot);
        return createdSlot;
    }

    private hasPath(startId: string, targetId: string, visited = new Set<string>()): boolean {
        if (startId === targetId) return true;
        if (visited.has(startId)) return false;
        visited.add(startId);
        const slot = this.slots.get(startId);
        if (!slot || slot.kind !== 'group') return false;
        for (let i = 0; i < slot.childIds.length; i++) {
            if (this.hasPath(slot.childIds[i], targetId, visited)) {
                return true;
            }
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
        forgeInvariant(
            slot.kind === 'unconfigured',
            'FORGE_REDDOT_DUPLICATE',
            `Red-dot node "${key.id}" is already defined as ${slot.kind}`,
        );
        return slot;
    }

    private resetSlot(slot: RedDotSlot): void {
        batch(() => {
            slot.detachRegistration?.();
            slot.detachRegistration = null;
            slot.kind = 'unconfigured';
            slot.source = undefined;
            slot.childIds = [];
            slot.aggregator = 'sum';
            slot.leafSignal.set(0);
            slot.activeFlag.set(false);
        });
    }

    private registerSlot(slot: RedDotSlot, owner: ScopeContract | undefined, configure: () => void): Disposable {
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.resetSlot(slot);
        };
        slot.detachRegistration = (owner ?? this.rootScope).onDispose(release);
        try {
            batch(() => {
                configure();
                slot.activeFlag.set(true);
            });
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
        return this.registerSlot(slot, owner, () => {
            slot.kind = 'leaf';
            slot.leafSignal.set(count);
        });
    }

    /** 让红点跟随数值或布尔信号，返回句柄用于解除关联。 */
    bindSignal(key: RedDotKey, source: ReadonlySignal<number | boolean>, owner?: ScopeContract): Disposable {
        const slot = this.assertAvailableForRegistration(key, owner);
        return this.registerSlot(slot, owner, () => {
            slot.kind = 'signal';
            slot.source = source;
        });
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
        const childIds = Array.from(new Set(children.map((c) => c.id)));
        for (let i = 0; i < childIds.length; i++) {
            const cid = childIds[i];
            forgeInvariant(
                !this.hasPath(cid, key.id),
                'FORGE_REDDOT_CYCLE',
                `Cycle detected in RedDot DAG when linking "${key.id}" -> "${cid}"`,
            );
            this.ensureSlot(cid);
        }

        return this.registerSlot(slot, owner, () => {
            slot.kind = 'group';
            slot.childIds = childIds;
            slot.aggregator = mode;
        });
    }

    /** 更新已定义叶子节点的提醒数量。 */
    setCount(key: RedDotKey, count: number): void {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        const validCount = normalizeCount(count);
        const slot = this.slots.get(key.id);
        forgeInvariant(
            slot !== undefined && slot.kind === 'leaf',
            'FORGE_REDDOT_NOT_LEAF',
            `Cannot call setCount on "${key.id}": must be registered via defineLeaf()`,
        );
        slot.leafSignal.set(validCount);
    }

    /** 读取指定红点当前的数量。 */
    getCount(key: RedDotKey): number {
        const slot = this.slots.get(key.id);
        return slot ? slot.computedOut.peek() : 0;
    }

    /** 取得红点计数的只读信号，适合 ViewModel 订阅。 */
    signalOf(key: RedDotKey): ReadonlySignal<number> {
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
            if (slot.kind !== 'unconfigured') activeCount++;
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
        this.rootScope.dispose();
        for (const slot of this.slots.values()) {
            slot.detachRegistration?.();
            slot.detachRegistration = null;
            slot.kind = 'unconfigured';
        }
        this.slots.clear();
    }
}
