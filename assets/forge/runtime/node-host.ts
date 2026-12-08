export interface RuntimeNode {
    readonly name: string;
}

export interface NodeHostAdapter<TNode extends RuntimeNode = RuntimeNode> {
    /** Schedules one callback after the current engine frame and returns its cancellation. */
    scheduleEndOfFrame?(callback: () => void): () => void;
    createNode(name: string): TNode;
    createFullscreenChild(parent: TNode, name: string): TNode;
    cloneNode(template: TNode): TNode;
    instantiatePrefab(prefabAsset: unknown): TNode;
    destroyNode(node: TNode): void;
    isDestroyed(node: TNode): boolean;

    getName(node: TNode): string;
    setName(node: TNode, name: string): void;
    getActive(node: TNode): boolean;
    setActive(node: TNode, active: boolean): void;

    getChildren(node: TNode): readonly TNode[];
    appendChild(parent: TNode, child: TNode): void;
    removeFromParent(node: TNode): void;
    setSiblingIndex(node: TNode, index: number): void;

    getPosition(node: TNode): { readonly x: number; readonly y: number };
    setPosition(node: TNode, x: number, y: number): void;
    setScale(node: TNode, x: number, y: number): void;
    getSize(node: TNode): { readonly width: number; readonly height: number };
    setSize(node: TNode, width: number, height: number): void;
    getAnchor(node: TNode): { readonly x: number; readonly y: number };
    setAnchor(node: TNode, ax: number, ay: number): void;
    getOpacity(node: TNode): number;
    setOpacity(node: TNode, opacity: number): void;

    setInputBlocked(node: TNode, blocked: boolean): void;

    setLabelText(node: TNode, text: string): void;
    setSpriteAsset(node: TNode, spriteAsset: unknown): void;
    onClick(node: TNode, handler: () => void): () => void;
    ownsScroll?(viewport: TNode, content: TNode): boolean;
    onDrag?(node: TNode, handler: (deltaX: number, deltaY: number) => void): () => void;

    /** Synchronous listener fired immediately when `node`'s local position changes (e.g. ScrollView Content). */
    onPositionChanged(node: TNode, listener: (x: number, y: number) => void): () => void;
}

export type NodePoolHost<TNode extends RuntimeNode> = Pick<
    NodeHostAdapter<TNode>,
    'scheduleEndOfFrame' | 'destroyNode' | 'isDestroyed' | 'setActive' | 'removeFromParent'
>;

export type PooledOverlayHost<TNode extends RuntimeNode> = NodePoolHost<TNode> &
    Pick<
        NodeHostAdapter<TNode>,
        'createNode' | 'appendChild' | 'setSize' | 'setPosition' | 'setOpacity' | 'setInputBlocked'
    >;

export type VirtualListHost<TNode extends RuntimeNode> = Pick<
    NodeHostAdapter<TNode>,
    | 'scheduleEndOfFrame'
    | 'getChildren'
    | 'getName'
    | 'getActive'
    | 'setActive'
    | 'setName'
    | 'cloneNode'
    | 'instantiatePrefab'
    | 'appendChild'
    | 'destroyNode'
    | 'isDestroyed'
    | 'setAnchor'
    | 'getSize'
    | 'setSize'
    | 'getPosition'
    | 'setPosition'
    | 'ownsScroll'
    | 'onPositionChanged'
    | 'onDrag'
>;
