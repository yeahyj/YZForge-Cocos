/** 框架对宿主节点要求的最小形状，测试可用普通对象实现。 */
export interface RuntimeNode {
    /** 节点名称，供定位、模板识别及诊断使用。 */
    readonly name: string;
}

/** 将宿主的节点创建、布局、渲染和输入接给运行时。Creator 项目直接使用 createCocosNodeHost。 */
export interface NodeHostAdapter<TNode extends RuntimeNode = RuntimeNode> {
    /** 将回调安排在帧末执行一次，返回取消函数。 */
    scheduleEndOfFrame?(callback: () => void): () => void;
    /** 创建命名节点。 */
    createNode(name: string): TNode;
    /** 在指定父节点下创建铺满父级的子节点。 */
    createFullscreenChild(parent: TNode, name: string): TNode;
    /** 以指定模板克隆节点树。 */
    cloneNode(template: TNode): TNode;
    /** 从已加载的预制体资产创建节点实例。 */
    instantiatePrefab(prefabAsset: unknown): TNode;
    /** 销毁节点及其引擎资源。 */
    destroyNode(node: TNode): void;
    /** 检查节点是否已销毁。 */
    isDestroyed(node: TNode): boolean;

    /** 读取节点名称。 */
    getName(node: TNode): string;
    /** 设置节点名称。 */
    setName(node: TNode, name: string): void;
    /** 读取节点自身的激活状态。 */
    getActive(node: TNode): boolean;
    /** 切换节点自身的激活状态。 */
    setActive(node: TNode, active: boolean): void;

    /** 返回当前子节点，顺序与层级树一致。 */
    getChildren(node: TNode): readonly TNode[];
    /** 把子节点挂到指定父节点。 */
    appendChild(parent: TNode, child: TNode): void;
    /** 从父节点拆下，便于停放或重新挂载。 */
    removeFromParent(node: TNode): void;
    /** 调整同一父节点下的排序索引。 */
    setSiblingIndex(node: TNode, index: number): void;

    /** 读取父节点坐标系内的位置。 */
    getPosition(node: TNode): { readonly x: number; readonly y: number };
    /** 设置节点在父级坐标系中的 x、y。 */
    setPosition(node: TNode, x: number, y: number): void;
    /** 设置二维缩放系数。 */
    setScale(node: TNode, x: number, y: number): void;
    /** 读取节点布局的宽与高。 */
    getSize(node: TNode): { readonly width: number; readonly height: number };
    /** 设置布局宽度和高度。 */
    setSize(node: TNode, width: number, height: number): void;
    /** 读取节点的归一化锚点。 */
    getAnchor(node: TNode): { readonly x: number; readonly y: number };
    /** 设置节点的归一化锚点。 */
    setAnchor(node: TNode, ax: number, ay: number): void;
    /** 读取节点透明度。 */
    getOpacity(node: TNode): number;
    /** 设置节点透明度，Creator 宿主使用 0 至 255。 */
    setOpacity(node: TNode, opacity: number): void;

    /** 设置此节点是否阻挡输入穿透。 */
    setInputBlocked(node: TNode, blocked: boolean): void;

    /** 写入文本节点的显示内容。 */
    setLabelText(node: TNode, text: string): void;
    /** 读取节点的当前精灵资源，供临时覆盖后恢复。 */
    getSpriteAsset?(node: TNode): unknown;
    /** 将已加载图片资产分配给目标节点。 */
    setSpriteAsset(node: TNode, spriteAsset: unknown): void;
    /** 监听节点点击，返回解绑定函数。 */
    onClick(node: TNode, handler: () => void): () => void;
    /** 判断该视口和内容节点是否已由原生滚动组件驱动。 */
    ownsScroll?(viewport: TNode, content: TNode): boolean;
    /** 接收每次拖动的横纵位移，返回解绑定函数。 */
    onDrag?(node: TNode, handler: (deltaX: number, deltaY: number) => void): () => void;

    /** 节点本地坐标变化时同步通知，返回取消监听函数。 */
    onPositionChanged(node: TNode, listener: (x: number, y: number) => void): () => void;
}

/** 节点池所需的宿主能力，包括帧末调度、显隐、拆卸及销毁节点。 */
export type NodePoolHost<TNode extends RuntimeNode> = Pick<
    NodeHostAdapter<TNode>,
    'scheduleEndOfFrame' | 'destroyNode' | 'isDestroyed' | 'setActive' | 'removeFromParent'
>;

/** 飞行奖励与提示层复用节点所需的布局、显示和池化能力。 */
export type PooledOverlayHost<TNode extends RuntimeNode> = NodePoolHost<TNode> &
    Pick<
        NodeHostAdapter<TNode>,
        'createNode' | 'appendChild' | 'setSize' | 'setPosition' | 'setOpacity' | 'setInputBlocked'
    >;

/** 虚拟列表所需的节点、布局及滚动接口，可用 Creator 适配器或测试宿主实现。 */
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
