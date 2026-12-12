import { Label, Node } from 'cc';
import { ForgeError, type Scope } from '@forge/core';

/** 在应用无法启动时给出可读提示。 */
export function showStartupError(root: Node, scope: Scope, error: unknown) {
    const node = new Node('StartupMessage');
    node.layer = root.layer;
    root.addChild(node);
    const label = node.addComponent(Label);
    label.fontSize = 32;
    label.lineHeight = 44;
    label.string =
        error instanceof ForgeError && error.code === 'FORGE_STORAGE_BUSY'
            ? '关闭其他游戏标签页后重试'
            : '无法启动，请重新进入';
    scope.onDispose(() => node.destroy());
}
