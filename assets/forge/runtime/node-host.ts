/**
 * Engine-agnostic Runtime Node Host Adapter & Deterministic In-Memory Host.
 *
 * Allows `UIManager`, `VirtualList`, `NodePool`, `SpriteSlotBinder`, `ForgeBoundView`,
 * and business views (`ShopPopup`) to execute identically in Cocos Creator 3.8.8
 * (via `cocos-bridge.ts`) and in fast Node unit tests.
 */

export interface RuntimeNode {
    readonly name: string;
}

export interface NodeHostAdapter<TNode extends RuntimeNode = RuntimeNode> {
    /** Schedules one callback after the current engine frame and returns its cancellation. */
    scheduleEndOfFrame?(callback: () => void): () => void;
    createNode(name: string): TNode;
    cloneNode(template: TNode): TNode;
    instantiatePrefab(prefabAsset: unknown): TNode;
    destroyNode(node: TNode): void;
    isDestroyed(node: TNode): boolean;

    getName(node: TNode): string;
    setName(node: TNode, name: string): void;
    getActive(node: TNode): boolean;
    setActive(node: TNode, active: boolean): void;

    getParent(node: TNode): TNode | null;
    getChildren(node: TNode): readonly TNode[];
    appendChild(parent: TNode, child: TNode): void;
    removeFromParent(node: TNode): void;
    setSiblingIndex(node: TNode, index: number): void;

    getPosition(node: TNode): { readonly x: number; readonly y: number };
    setPosition(node: TNode, x: number, y: number): void;
    getScale(node: TNode): { readonly x: number; readonly y: number };
    setScale(node: TNode, x: number, y: number): void;
    getSize(node: TNode): { readonly width: number; readonly height: number };
    setSize(node: TNode, width: number, height: number): void;
    getAnchor(node: TNode): { readonly x: number; readonly y: number };
    setAnchor(node: TNode, ax: number, ay: number): void;
    getOpacity(node: TNode): number;
    setOpacity(node: TNode, opacity: number): void;

    setInputBlocked(node: TNode, blocked: boolean): void;
    isInputBlocked(node: TNode): boolean;

    getComponent(node: TNode, componentType: string): unknown;
    setLabelText(node: TNode, text: string): void;
    getLabelText(node: TNode): string;
    setSpriteAsset(node: TNode, spriteAsset: unknown): void;
    getSpriteAsset(node: TNode): unknown;
    onClick(node: TNode, handler: () => void): () => void;
    onDrag?(node: TNode, handler: (deltaX: number, deltaY: number) => void): () => void;

    /** Synchronous listener fired immediately when `node`'s local position changes (e.g. ScrollView Content). */
    onPositionChanged(node: TNode, listener: (x: number, y: number) => void): () => void;
}

export class MockRuntimeNode implements RuntimeNode {
    name: string;
    active = true;
    destroyed = false;
    parent: MockRuntimeNode | null = null;
    readonly children: MockRuntimeNode[] = [];
    x = 0;
    y = 0;
    scaleX = 1;
    scaleY = 1;
    width = 100;
    height = 100;
    anchorX = 0.5;
    anchorY = 0.5;
    opacity = 255;
    inputBlocked = false;
    labelText = '';
    spriteAsset: unknown = null;
    readonly components = new Map<string, unknown>();
    private readonly clickListeners: Array<() => void> = [];
    private readonly dragListeners: Array<(dx: number, dy: number) => void> = [];
    private readonly posListeners: Array<(x: number, y: number) => void> = [];

    constructor(name: string) {
        this.name = name;
    }

    addComponent<T>(typeName: string, instance: T): T {
        this.components.set(typeName, instance);
        return instance;
    }

    triggerClick(): boolean {
        if (!this.active || this.destroyed || this.isHierarchyInputBlocked()) {
            return false;
        }
        const snapshot = this.clickListeners.slice();
        for (let i = 0; i < snapshot.length; i++) {
            snapshot[i]();
        }
        return snapshot.length > 0;
    }

    triggerDrag(deltaX: number, deltaY: number): boolean {
        if (!this.active || this.destroyed || this.isHierarchyInputBlocked()) {
            return false;
        }
        return dispatchDragListeners(this, deltaX, deltaY);
    }

    getDragListenersSnapshot(): Array<(dx: number, dy: number) => void> {
        return this.dragListeners.slice();
    }

    private isHierarchyInputBlocked(): boolean {
        return hasBlockedAncestor(this);
    }

    addClickListener(fn: () => void): () => void {
        this.clickListeners.push(fn);
        return () => {
            const idx = this.clickListeners.indexOf(fn);
            if (idx >= 0) this.clickListeners.splice(idx, 1);
        };
    }

    addDragListener(fn: (dx: number, dy: number) => void): () => void {
        this.dragListeners.push(fn);
        return () => {
            const idx = this.dragListeners.indexOf(fn);
            if (idx >= 0) this.dragListeners.splice(idx, 1);
        };
    }

    addPositionListener(fn: (x: number, y: number) => void): () => void {
        this.posListeners.push(fn);
        return () => {
            const idx = this.posListeners.indexOf(fn);
            if (idx >= 0) this.posListeners.splice(idx, 1);
        };
    }

    notifyPositionChanged(): void {
        const snapshot = this.posListeners.slice();
        for (let i = 0; i < snapshot.length; i++) {
            snapshot[i](this.x, this.y);
        }
    }

    cloneDeep(): MockRuntimeNode {
        const copy = new MockRuntimeNode(this.name);
        copy.active = this.active;
        copy.x = this.x;
        copy.y = this.y;
        copy.scaleX = this.scaleX;
        copy.scaleY = this.scaleY;
        copy.width = this.width;
        copy.height = this.height;
        copy.anchorX = this.anchorX;
        copy.anchorY = this.anchorY;
        copy.opacity = this.opacity;
        copy.labelText = this.labelText;
        copy.spriteAsset = this.spriteAsset;
        for (const [k, v] of Array.from(this.components.entries())) {
            copy.components.set(k, v);
        }
        for (let i = 0; i < this.children.length; i++) {
            const childCopy = this.children[i].cloneDeep();
            childCopy.parent = copy;
            copy.children.push(childCopy);
        }
        return copy;
    }

    findByPath(path: string): MockRuntimeNode | null {
        return findNodeByPath(this, path);
    }
}

function dispatchDragListeners(start: MockRuntimeNode, deltaX: number, deltaY: number): boolean {
    let handled = false;
    for (let cur: MockRuntimeNode | null = start; cur !== null; cur = cur.parent) {
        if (!cur.active || cur.inputBlocked) break;
        const snapshot = cur.getDragListenersSnapshot();
        for (let i = 0; i < snapshot.length; i++) {
            handled = true;
            snapshot[i](deltaX, deltaY);
        }
    }
    return handled;
}

function hasBlockedAncestor(start: MockRuntimeNode): boolean {
    for (let cur: MockRuntimeNode | null = start; cur !== null; cur = cur.parent) {
        if (!cur.active || cur.inputBlocked) return true;
    }
    return false;
}

function findNodeByPath(start: MockRuntimeNode, path: string): MockRuntimeNode | null {
    if (path === '') return start;
    const segments = path.split('/');
    let current: MockRuntimeNode | null = start;
    for (let i = 0; i < segments.length && current !== null; i++) {
        const seg = segments[i];
        current = current.children.find((c) => c.name === seg) ?? null;
    }
    return current;
}

export interface MemoryPrefabAsset {
    readonly name: string;
    readonly createTree: () => MockRuntimeNode;
}

export function createMemoryNodeHost(): NodeHostAdapter<MockRuntimeNode> {
    return {
        createNode: (name) => new MockRuntimeNode(name),
        cloneNode: (template) => template.cloneDeep(),
        instantiatePrefab: (prefabAsset) => {
            if (prefabAsset instanceof MockRuntimeNode) {
                return prefabAsset.cloneDeep();
            }
            const spec = prefabAsset as Partial<MemoryPrefabAsset> | undefined;
            if (spec && typeof spec.createTree === 'function') {
                return spec.createTree();
            }
            return new MockRuntimeNode('PrefabInstance');
        },
        destroyNode: (node) => {
            if (node.destroyed) return;
            if (node.parent) {
                const idx = node.parent.children.indexOf(node);
                if (idx >= 0) node.parent.children.splice(idx, 1);
                node.parent = null;
            }
            const markDestroyed = (n: MockRuntimeNode) => {
                n.destroyed = true;
                n.active = false;
                for (let i = 0; i < n.children.length; i++) {
                    markDestroyed(n.children[i]);
                }
            };
            markDestroyed(node);
        },
        isDestroyed: (node) => node.destroyed,
        getName: (node) => node.name,
        setName: (node, name) => {
            node.name = name;
        },
        getActive: (node) => node.active,
        setActive: (node, active) => {
            node.active = active;
        },
        getParent: (node) => node.parent,
        getChildren: (node) => node.children,
        appendChild: (parent, child) => {
            if (child.parent === parent) return;
            if (child.parent) {
                const idx = child.parent.children.indexOf(child);
                if (idx >= 0) child.parent.children.splice(idx, 1);
            }
            child.parent = parent;
            parent.children.push(child);
        },
        removeFromParent: (node) => {
            if (!node.parent) return;
            const idx = node.parent.children.indexOf(node);
            if (idx >= 0) node.parent.children.splice(idx, 1);
            node.parent = null;
        },
        setSiblingIndex: (node, index) => {
            const parent = node.parent;
            if (!parent) return;
            const cur = parent.children.indexOf(node);
            if (cur < 0) return;
            parent.children.splice(cur, 1);
            const clamped = Math.max(0, Math.min(parent.children.length, index));
            parent.children.splice(clamped, 0, node);
        },
        getPosition: (node) => ({ x: node.x, y: node.y }),
        setPosition: (node, x, y) => {
            if (node.x === x && node.y === y) return;
            node.x = x;
            node.y = y;
            node.notifyPositionChanged();
        },
        getScale: (node) => ({ x: node.scaleX, y: node.scaleY }),
        setScale: (node, x, y) => {
            node.scaleX = x;
            node.scaleY = y;
        },
        getSize: (node) => ({ width: node.width, height: node.height }),
        setSize: (node, width, height) => {
            node.width = width;
            node.height = height;
        },
        getAnchor: (node) => ({ x: node.anchorX, y: node.anchorY }),
        setAnchor: (node, ax, ay) => {
            node.anchorX = ax;
            node.anchorY = ay;
        },
        getOpacity: (node) => node.opacity,
        setOpacity: (node, opacity) => {
            node.opacity = Math.max(0, Math.min(255, opacity));
        },
        setInputBlocked: (node, blocked) => {
            node.inputBlocked = blocked;
        },
        isInputBlocked: (node) => node.inputBlocked,
        getComponent: (node, componentType) => node.components.get(componentType),
        setLabelText: (node, text) => {
            node.labelText = text;
        },
        getLabelText: (node) => node.labelText,
        setSpriteAsset: (node, spriteAsset) => {
            node.spriteAsset = spriteAsset;
        },
        getSpriteAsset: (node) => node.spriteAsset,
        onClick: (node, handler) => node.addClickListener(handler),
        onDrag: (node, handler) => node.addDragListener(handler),
        onPositionChanged: (node, listener) => node.addPositionListener(listener),
    };
}
