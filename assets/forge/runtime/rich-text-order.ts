import { _decorator, CCInteger, Component, Node, RichText, Sorting2D, SortingLayers, UIRenderer } from 'cc';

const { ccclass, disallowMultiple, executeInEditMode, property, requireComponent } = _decorator;

/** RichText draws with pooled child renderers. Give each text or image run the order of its paragraph. */
@ccclass('forge.RichTextOrder')
@requireComponent(RichText)
@disallowMultiple
@executeInEditMode
export class RichTextOrder extends Component {
    @property private _sortingOrder = 0;

    /** 该段富文本在默认 2D 排序层中的绘制顺序。 */
    @property({ type: CCInteger })
    get sortingOrder(): number {
        return this._sortingOrder;
    }
    set sortingOrder(value: number) {
        this._sortingOrder = value;
        if (this.enabledInHierarchy) this.applyToChildren();
    }

    protected onEnable(): void {
        this.node.on(Node.EventType.CHILD_ADDED, this.applyToRun, this);
        this.node.on(Node.EventType.CHILD_REMOVED, this.releaseRun, this);
        this.applyToChildren();
    }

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
