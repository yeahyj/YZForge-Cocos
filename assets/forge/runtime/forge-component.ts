import { _decorator, Component, Node } from 'cc';
import { ForgeError, forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';

const { ccclass } = _decorator;

/**
 * Cocos Creator 3.8.8 Managed Component Base Class (1 @ccclass Component per script file).
 * Provides an owned synchronous `Scope` and single-pass O(N) dictionary-cached child path resolution.
 */
@ccclass('forge.ForgeComponent')
export class ForgeComponent extends Component {
    private _scope: Scope | null = null;
    private _pathMap: Map<string, Node> | null = null;
    private _componentCache: Map<string, unknown> | null = null;

    protected get scope(): Scope {
        if (this._scope === null || this._scope.disposed) {
            this._scope = new Scope(`comp:${this.node.name}`);
        }
        return this._scope;
    }

    protected ensureBoundDictionary(): void {
        if (this._pathMap !== null) return;
        const map = new Map<string, Node>();
        const walk = (current: Node, currentPath: string, isRoot: boolean) => {
            if (!isRoot && !map.has(currentPath)) {
                map.set(currentPath, current);
            }
            const children = current.children;
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                const nextPath = isRoot ? child.name : `${currentPath}/${child.name}`;
                walk(child, nextPath, false);
            }
        };
        walk(this.node, '', true);
        this._pathMap = map;
        this._componentCache = new Map<string, unknown>();
    }

    protected invalidateBoundDictionary(): void {
        this._pathMap = null;
        this._componentCache = null;
    }

    protected resolveBoundNode(path: string): Node {
        if (this._pathMap === null) {
            this.ensureBoundDictionary();
        }
        const hit = this._pathMap!.get(path) ?? this.node.getChildByPath(path) ?? undefined;
        if (hit === undefined) {
            throw new ForgeError(
                'FORGE_BINDING_NODE_MISSING',
                `Bound node at path "${path}" was not found under "${this.node.name}"`,
                { path },
            );
        }
        this._pathMap!.set(path, hit);
        return hit;
    }

    protected resolveOptionalNode(path: string): Node | null {
        if (this._pathMap === null) {
            this.ensureBoundDictionary();
        }
        return this._pathMap!.get(path) ?? this.node.getChildByPath(path);
    }

    protected resolveBoundComponent<TComp = unknown>(
        path: string,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        componentType: string | (new (...args: any[]) => TComp),
    ): TComp {
        if (this._componentCache === null) {
            this.ensureBoundDictionary();
        }
        const typeKey = typeof componentType === 'string' ? componentType : componentType.name;
        const cacheKey = `${path}::${typeKey}`;
        if (this._componentCache!.has(cacheKey)) {
            return this._componentCache!.get(cacheKey) as TComp;
        }
        const targetNode = path === '' ? this.node : this.resolveBoundNode(path);
        const comp =
            typeof componentType === 'string'
                ? (targetNode.getComponent(componentType) ??
                  (componentType.startsWith('cc.') ? targetNode.getComponent(componentType.slice(3)) : null))
                : targetNode.getComponent(componentType as unknown as new (...args: unknown[]) => Component);
        forgeInvariant(
            comp !== undefined && comp !== null,
            'FORGE_BINDING_COMPONENT_MISSING',
            `Bound component "${typeKey}" missing on node "${path}"`,
            { path, componentType: typeKey },
        );
        this._componentCache!.set(cacheKey, comp);
        return comp as TComp;
    }

    protected onReady(_scope: Scope): void {
        /* Overridden by subclasses */
    }

    protected onDispose(): void {
        /* Overridden by subclasses */
    }

    protected onLoad(): void {
        this.onReady(this.scope);
    }

    protected onDestroy(): void {
        this.onDispose();
        this._pathMap = null;
        this._componentCache = null;
        if (this._scope !== null) {
            const s = this._scope;
            this._scope = null;
            s.dispose();
        }
    }
}
