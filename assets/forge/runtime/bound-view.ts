import type { ManagedViewInstance, ScopeContract, ViewSessionHandle } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';
import type { NodeHostAdapter, RuntimeNode } from './node-host';

export interface BindingDescriptor {
    readonly prop: string;
    readonly path: string;
    readonly kind: 'node' | 'template' | 'component';
    readonly component: string;
}

/**
 * Single-pass O(N) dictionary-cached Prefab binding base class.
 *
 * Scans the instantiated hierarchy ONCE on mount to populate `pathMap`, resolving
 * all generated strongly-typed node & component getters in O(1) without mutating `.prefab`!
 */
export abstract class ForgeBoundView<
    P = void,
    R = void,
    TNode extends RuntimeNode = RuntimeNode,
> implements ManagedViewInstance<P, R, TNode> {
    readonly node: TNode;
    protected readonly host: NodeHostAdapter<TNode>;
    protected session!: ViewSessionHandle<P, R>;

    private pathMap: Map<string, TNode> | null = null;
    private componentCache: Map<string, unknown> | null = null;

    constructor(host: NodeHostAdapter<TNode>, rootNode: TNode) {
        this.host = host;
        this.node = rootNode;
    }

    protected abstract get bindingDescriptors(): readonly BindingDescriptor[];

    onMount(session: ViewSessionHandle<P, R>): void {
        this.session = session;
        this.ensureBoundDictionary();
        this.onBind(session);
    }

    protected abstract onBind(session: ViewSessionHandle<P, R>): void;

    onSuspend?(): void;
    onResume?(): void;
    playEnterTransition?(transitionScope: ScopeContract): Promise<void> | void;
    playExitTransition?(transitionScope: ScopeContract): Promise<void> | void;

    onResetForPool(): void {
        // Keep `pathMap` cached across `keepOne` pool reuse since node hierarchy is invariant!
    }

    protected ensureBoundDictionary(): void {
        if (this.pathMap !== null) return;
        const map = new Map<string, TNode>();
        const walk = (current: TNode, currentPath: string, isRoot: boolean) => {
            if (!isRoot && !map.has(currentPath)) {
                map.set(currentPath, current);
            }
            const children = this.host.getChildren(current);
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                const childName = this.host.getName(child);
                const nextPath = isRoot ? childName : `${currentPath}/${childName}`;
                walk(child, nextPath, false);
            }
        };
        walk(this.node, '', true);
        this.pathMap = map;
        this.componentCache = new Map<string, unknown>();

        // Validate all declared bindings upfront on mount so missing nodes fail fast with exact path!
        const descriptors = this.bindingDescriptors;
        for (let i = 0; i < descriptors.length; i++) {
            const desc = descriptors[i];
            if (desc.kind === 'node' || desc.kind === 'template') {
                this.resolveBoundNode(desc.path);
            } else {
                this.resolveBoundComponent(desc.path, desc.component);
            }
        }
    }

    protected resolveBoundNode(path: string): TNode {
        if (this.pathMap === null) {
            this.ensureBoundDictionary();
        }
        const hit = this.pathMap!.get(path);
        if (hit === undefined) {
            throw new ForgeError(
                'FORGE_BINDING_NODE_MISSING',
                `Bound node at path "${path}" was not found under "${this.host.getName(this.node)}"`,
                { path },
            );
        }
        return hit;
    }

    protected resolveBoundComponent<TComp = unknown>(path: string, componentType: string): TComp {
        if (this.componentCache === null) {
            this.ensureBoundDictionary();
        }
        const cacheKey = `${path}::${componentType}`;
        if (this.componentCache!.has(cacheKey)) {
            return this.componentCache!.get(cacheKey) as TComp;
        }
        const targetNode = this.resolveBoundNode(path);
        const comp = this.host.getComponent(targetNode, componentType);
        forgeInvariant(
            comp !== undefined && comp !== null,
            'FORGE_BINDING_COMPONENT_MISSING',
            `Bound component "${componentType}" missing on node "${path}"`,
            { path, componentType },
        );
        this.componentCache!.set(cacheKey, comp);
        return comp as TComp;
    }
}
