import { Button, Color, game, Graphics, Label, LabelOutline, Node, UIOpacity, UITransform, view } from 'cc';
import { ForgeError, type Scope } from '@forge/core';
import { ToastQueue, type NodeHostAdapter } from '@forge/runtime';
import { onCocosFrame, watchCocosViewport } from '@forge/runtime/cocos-bridge';

function drawWarmPill(node: Node, width: number, height: number): void {
    const bg = new Node('PillBg');
    bg.layer = node.layer;
    bg.addComponent(UITransform).setContentSize(width, height);
    const g = bg.addComponent(Graphics);
    g.fillColor = new Color(46, 28, 16, 232);
    g.strokeColor = new Color(242, 202, 122, 240);
    g.lineWidth = 3;
    g.roundRect(-width / 2, -height / 2, width, height, height / 2);
    g.fill();
    g.stroke();
    node.addChild(bg);
}

function fitNotice(node: Node, width: number, scope: Scope) {
    const fit = () => {
        const scale = Math.min(1, Math.max(1, view.getVisibleSize().width - 24) / width);
        node.setScale(scale, scale, 1);
    };
    fit();
    watchCocosViewport(scope, fit, node, false);
}

/** 示例项目的启动失败提示。 */
export function showStartupError(root: Node, scope: Scope, error: unknown) {
    const holder = new Node('StartupNotice');
    holder.layer = root.layer;
    holder.addComponent(UITransform).setContentSize(760, 88);
    drawWarmPill(holder, 760, 88);
    root.addChild(holder);
    fitNotice(holder, 760, scope);
    const message = new Node('StartupMessage');
    message.layer = root.layer;
    holder.addChild(message);
    const label = message.addComponent(Label);
    label.fontSize = 30;
    label.lineHeight = 40;
    label.color = new Color(255, 246, 224, 255);
    label.string =
        error instanceof ForgeError && error.code === 'FORGE_STORAGE_BUSY'
            ? '游戏已在其他标签页运行，关闭后可重新进入'
            : '无法安全打开存档，请重新进入';
    scope.onDispose(() => holder.destroy());
}

/** 示例项目的提示条样式和位置。 */
export function createToasts(uiRoot: Node, rootScope: Scope, host: NodeHostAdapter<Node>) {
    const toastLayer = new Node('ToastOverlay');
    toastLayer.layer = uiRoot.layer;
    toastLayer.addComponent(UITransform).setContentSize(1280, 720);
    toastLayer.setPosition(0, 320, 0);
    uiRoot.addChild(toastLayer);
    rootScope.onDispose(() => {
        if (toastLayer.isValid) toastLayer.destroy();
    });

    const toastHost = {
        ...host,
        setLabelText: (node: Node, text: string) => {
            const lbl = node.getComponentInChildren(Label) ?? node.addComponent(Label);
            lbl.string = text;
        },
    };
    const toasts = rootScope.own(
        new ToastQueue<Node>({
            container: toastLayer,
            host: toastHost,
            stackSpacingY: 68,
            createToastNode: () => {
                const item = new Node('ToastItem');
                item.layer = uiRoot.layer;
                item.addComponent(UITransform).setContentSize(468, 56);
                item.addComponent(UIOpacity);
                drawWarmPill(item, 468, 56);
                const textNode = new Node('Text');
                textNode.layer = uiRoot.layer;
                textNode.addComponent(UITransform).setContentSize(432, 40);
                const label = textNode.addComponent(Label);
                label.fontSize = 24;
                label.lineHeight = 32;
                label.isBold = true;
                label.overflow = Label.Overflow.SHRINK;
                label.horizontalAlign = Label.HorizontalAlign.CENTER;
                label.verticalAlign = Label.VerticalAlign.CENTER;
                label.color = new Color(255, 248, 224, 255);
                const outline = textNode.addComponent(LabelOutline);
                outline.color = new Color(54, 28, 12, 220);
                outline.width = 2;
                item.addChild(textNode);
                return item;
            },
        }),
    );

    const stepToasts = () => {
        toasts.step(Math.min(game.deltaTime, 0.05) * 1000);
    };
    onCocosFrame('update', stepToasts, rootScope);

    return toasts;
}

/** 大厅加载失败后允许重试，第一次点击后即解绑。 */
export function showLobbyRetry(uiRoot: Node, rootScope: Scope, openLobby: () => void) {
    const owner = rootScope.child('retry-lobby');
    const retry = new Node('btn_retry_lobby');
    retry.layer = uiRoot.layer;
    retry.addComponent(UITransform).setContentSize(480, 80);
    drawWarmPill(retry, 480, 80);
    uiRoot.addChild(retry);
    fitNotice(retry, 480, owner);
    const labelNode = new Node('Caption');
    labelNode.layer = uiRoot.layer;
    retry.addChild(labelNode);
    const label = labelNode.addComponent(Label);
    label.string = '大厅加载失败，点击重试';
    label.fontSize = 30;
    label.lineHeight = 38;
    label.color = new Color(255, 246, 224, 255);
    retry.addComponent(Button);
    const again = () => {
        owner.dispose();
        openLobby();
    };
    retry.on(Button.EventType.CLICK, again);
    owner.onDispose(() => {
        retry.off(Button.EventType.CLICK, again);
        retry.destroy();
    });
}
