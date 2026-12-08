import { _decorator, CCInteger, Component, Node, RichText, Sorting2D, SortingLayers, UIRenderer } from 'cc';

const { ccclass, disallowMultiple, executeInEditMode, property, requireComponent } = _decorator;

/** 让一段富文本的文字和图片子节点沿用同一绘制顺序，适合与其他窗口内容交叠的场景。 */
@ccclass('forge.RichTextOrder')
@requireComponent(RichText)
@disallowMultiple
@executeInEditMode
export class RichTextOrder extends Component {
    @property private _sortingOrder = 0;

    /** 整段富文本在默认二维排序层中的绘制顺序。 */
    @property({ type: CCInteger })
    get sortingOrder(): number {
        return this._sortingOrder;
    }
    /** 整段富文本在默认二维排序层中的绘制顺序。 */
    set sortingOrder(value: number) {
        this._sortingOrder = value;
        if (this.enabledInHierarchy) this.applyToChildren();
    }

    /** 启用时给已有和后续创建的富文本子节点应用排序。 */
    protected onEnable(): void {
        this.node.on(Node.EventType.CHILD_ADDED, this.applyToRun, this);
        this.node.on(Node.EventType.CHILD_REMOVED, this.releaseRun, this);
        this.applyToChildren();
    }

    /** 停用时解除监听并重置子节点排序。 */
    protected onDisable(): void {
        this.node.off(Node.EventType.CHILD_ADDED, this.applyToRun, this);
        this.node.off(Node.EventType.CHILD_REMOVED, this.releaseRun, this);
        for (const child of this.node.children) this.releaseRun(child);
    }

    private applyToChildren(): void {
        for (const child of this.node.children) this.applyToRun(child);
    }

    private applyToRun(child: Node): void {
        if (!child.getComponent(UIRenderer)) return;
        // Creator activates a pooled run after CHILD_ADDED. Its Sorting2D reapplies this order on activation.
        const sort = child.getComponent(Sorting2D) ?? child.addComponent(Sorting2D);
        sort.sortingLayer = SortingLayers.Enum.default;
        sort.sortingOrder = this._sortingOrder;
        sort.enabled = true;
    }

    private releaseRun(child: Node): void {
        const sort = child.getComponent(Sorting2D);
        if (sort) sort.sortingOrder = 0;
    }
}
