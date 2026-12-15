import { _decorator, Node } from 'cc';
import type { UIManager } from '@forge/runtime';
import { createCocosApp } from '../forge/runtime/cocos-app.ts';
import { showStartupError } from './BootFeedback.ts';
import { ForgeComponent } from '@forge/runtime/forge-component';
import { launch, savePrefix } from './Project.ts';
const { ccclass, property } = _decorator;

/** 启动应用，交由 Project 组装实际游戏。 */
@ccclass('boot.GameRoot')
export class GameRoot extends ForgeComponent {
    @property(Node) private uiRoot: Node | null = null;

    /** 可选的初始进度，由项目入口解释。 */
    @property({ tooltip: 'Initial stage override' }) initialStage = 0;
    private windows?: UIManager<Node>;
    /** 取得已启动的窗口管理器，启动完成前或场景销毁后为 undefined。 */
    get uiManager() {
        return this.windows;
    }

    /** 场景启动时建立应用作用域，等存档就绪再打开首个页面。 */
    protected start(): void {
        const owner = this.scope;
        const uiRoot = this.uiRoot ?? this.node;
        void createCocosApp({ rootNode: uiRoot, owner, savePrefix })
            .then(async (app) => {
                if (app.scope.disposed) return;
                try {
                    this.windows = app.ui;
                    app.scope.onDispose(() => {
                        this.windows = undefined;
                    });
                    await launch(app, uiRoot, this.initialStage);
                } catch (error) {
                    app.scope.dispose();
                    throw error;
                }
            })
            .catch((error: unknown) => {
                if (owner.disposed) return;
                console.error('[GameRoot] Cannot start game', error);
                showStartupError(uiRoot, owner, error);
            });
    }
}
