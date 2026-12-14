import { Button, Color, Graphics, Label, Node, UITransform, Widget } from 'cc';
import type { Confirmation, ManagedViewInstance, ViewSessionHandle } from '../contracts';
import { playCocosScaleFadeTransition } from './cocos-transition.ts';

function box(parent: Node, name: string, width: number, height: number, x: number, y: number): Node {
    const node = new Node(name);
    node.layer = parent.layer;
    node.addComponent(UITransform).setContentSize(width, height);
    parent.addChild(node);
    node.setPosition(x, y);
    return node;
}

function fill(node: Node, width: number, height: number, color: Color, radius: number) {
    const g = node.addComponent(Graphics);
    g.fillColor = color;
    g.roundRect(-width / 2, -height / 2, width, height, radius);
    g.fill();
}

function text(
    parent: Node,
    name: string,
    content: string,
    width: number,
    height: number,
    y: number,
    size: number,
    color: Color,
) {
    const label = box(parent, name, width, height, 0, y).addComponent(Label);
    label.fontSize = size;
    label.lineHeight = Math.ceil(size * 1.35);
    label.overflow = Label.Overflow.SHRINK;
    label.enableWrapText = true;
    label.horizontalAlign = Label.HorizontalAlign.CENTER;
    label.verticalAlign = Label.VerticalAlign.CENTER;
    label.color = color;
    label.string = content;
}

function action(panel: Node, session: ViewSessionHandle<Confirmation, boolean>, accept: boolean) {
    const node = box(panel, accept ? 'btn_accept' : 'btn_cancel', 256, 76, accept ? 138 : -138, -111);
    fill(node, 256, 76, accept ? new Color(28, 111, 102) : new Color(231, 237, 240), 18);
    text(
        node,
        'caption',
        accept ? session.params.accept : session.params.cancel,
        222,
        58,
        0,
        30,
        accept ? Color.WHITE : new Color(40, 58, 73),
    );
    node.addComponent(Button);
    const click = () => {
        if (!session.isInputLocked()) void session.finish(accept);
    };
    node.on(Button.EventType.CLICK, click);
    session.scope.onDispose(() => node.off(Button.EventType.CLICK, click));
}

/** 短文本双按钮确认框，全屏遮罩与内层动画分开布局。 */
export function createCocosConfirmation(): ManagedViewInstance<Confirmation, boolean, Node> {
    const root = new Node('ForgeConfirmation');
    const frame = root.addComponent(UITransform);
    let panel: Node;
    return {
        node: root,
        onMount(session) {
            root.layer = root.parent!.layer;
            const widget = root.addComponent(Widget);
            widget.isAlignLeft = widget.isAlignRight = widget.isAlignTop = widget.isAlignBottom = true;
            widget.left = widget.right = widget.top = widget.bottom = 0;
            widget.alignMode = Widget.AlignMode.ALWAYS;
            widget.updateAlignment();
            const mask = root.addComponent(Graphics);
            mask.fillColor = new Color(9, 20, 36, 156);
            const holder = box(root, 'Layout', 640, 380, 0, 0);
            panel = box(holder, 'Panel', 640, 380, 0, 0);
            const resize = () => {
                mask.clear();
                mask.rect(-frame.width / 2, -frame.height / 2, frame.width, frame.height);
                mask.fill();
                const scale = Math.min(1, frame.width / 704, frame.height / 444);
                holder.setScale(scale, scale, 1);
            };
            resize();
            root.on(Node.EventType.SIZE_CHANGED, resize);
            session.visualScope.onDispose(() => root.off(Node.EventType.SIZE_CHANGED, resize));
            fill(panel, 640, 380, new Color(252, 253, 254), 32);
            text(panel, 'title', session.params.title, 544, 64, 122, 38, new Color(27, 46, 61));
            text(panel, 'message', session.params.message, 544, 128, 20, 30, new Color(66, 85, 100));
            action(panel, session, false);
            action(panel, session, true);
        },
        playEnterTransition: (scope) => playCocosScaleFadeTransition(panel, 'enter', 0.16, scope),
        playExitTransition: (scope) => playCocosScaleFadeTransition(panel, 'exit', 0.12, scope),
    };
}
