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
export interface RedDotHost<TNode> {
    isDestroyed(node: TNode): boolean;
    setActive(node: TNode, active: boolean): void;
    setLabelText(node: TNode, text: string): void;
}

interface RedDotSlot {
    readonly id: string;
    kind: 'unconfigured' | 'leaf' | 'signal' | 'group';
    readonly leafSignal: Signal<number>;
    readonly activeFlag: Signal<boolean>;
    childIds: readonly string[];
    aggregator: RedDotAggregateMode | RedDotComputeFn;
    readonly computedOut: Computed<number>;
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

/**
 * Declarative Red-Dot DAG Engine built on `@forge/core` `Computed` Signals.
 *
 * - Supports true Directed Acyclic Graphs (a single leaf or sub-group can feed multiple parent groups!)
 * - Static/runtime cycle check (`FORGE_REDDOT_CYCLE`) when wiring group edges
 * - Order-independent lazy slot resolution (subscribe or define parent groups BEFORE or AFTER leaves!)
 * - Zero leaked upstream signal subscriptions when UI `bindNode` scopes dispose
 */
export class RedDotEngine<TNode = object> implements RedDotEngineContract<TNode> {
    private readonly rootScope = new Scope('red-dot-engine');
    private readonly slots = new Map<string, RedDotSlot>();
    private disposed = false;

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
                if (createdSlot.kind === 'leaf' || createdSlot.kind === 'signal') {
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
            slot.childIds = [];
            slot.aggregator = 'sum';
            slot.leafSignal.set(0);
            slot.activeFlag.set(false);
        });
    }

    defineLeaf(key: RedDotKey, initialCount = 0, owner?: ScopeContract): Disposable {
        const validCount = normalizeCount(initialCount);
        const slot = this.assertAvailableForRegistration(key, owner);

        batch(() => {
            slot.kind = 'leaf';
            slot.leafSignal.set(validCount);
            slot.activeFlag.set(true);
        });

        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.resetSlot(slot);
        };
        if (owner) {
            slot.detachRegistration = owner.onDispose(release);
        }
        return Object.freeze({ dispose: release });
    }

    bindSignal(key: RedDotKey, source: ReadonlySignal<number | boolean>, owner?: ScopeContract): Disposable {
        const slot = this.assertAvailableForRegistration(key, owner);
        const regScope = (owner ?? this.rootScope).child(`reddot-sig:${key.id}`);

        batch(() => {
            slot.kind = 'signal';
            slot.activeFlag.set(true);
            effect(() => {
                slot.leafSignal.set(normalizeCount(source()));
            }, regScope);
        });

        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            if (!regScope.disposed) regScope.dispose();
            this.resetSlot(slot);
        };
        slot.detachRegistration = () => {
            if (!regScope.disposed) regScope.dispose();
        };
        if (owner) {
            owner.onDispose(release);
        }
        return Object.freeze({ dispose: release });
    }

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

        batch(() => {
            slot.kind = 'group';
            slot.childIds = childIds;
            slot.aggregator = mode;
            slot.activeFlag.set(true);
        });

        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.resetSlot(slot);
        };
        if (owner) {
            slot.detachRegistration = owner.onDispose(release);
        }
        return Object.freeze({ dispose: release });
    }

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

    getCount(key: RedDotKey): number {
        const slot = this.slots.get(key.id);
        return slot ? slot.computedOut.peek() : 0;
    }

    signalOf(key: RedDotKey): ReadonlySignal<number> {
        return this.ensureSlot(key.id).computedOut;
    }

    bindNode(
        key: RedDotKey,
        badgeNode: TNode,
        owner: ScopeContract,
        options: RedDotBindOptions<TNode> = {},
    ): () => void {
        forgeInvariant(!this.disposed, 'FORGE_REDDOT_DISPOSED', 'RedDotEngine is disposed');
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot bind red-dot node on disposed Scope');
        forgeInvariant(this.host !== undefined, 'FORGE_REDDOT_NO_HOST', 'NodeHostAdapter is required for bindNode()');

        const host = this.host;
        const sig = this.signalOf(key);
        const display = options.display ?? (options.labelNode ? 'count' : 'dot');
        const maxDisplay = Math.max(1, options.maxDisplayCount ?? 99);
        const bindScope = owner.child(`reddot-ui:${key.id}`);

        const fx = effect(() => {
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

        return () => {
            fx.dispose();
            if (!bindScope.disposed) bindScope.dispose();
        };
    }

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
