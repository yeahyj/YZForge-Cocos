import {
    _decorator,
    Button,
    type Color,
    Component,
    game,
    isValid,
    type Label,
    Node,
    type ProgressBar,
    type RichText,
    type Sprite,
    type Toggle,
} from 'cc';
import type { AssetCacheContract, AssetKey, ScopeContract, VirtualListHandle } from '../contracts';
import { Scope } from '../core/scope.ts';
import { onCocosFrame } from './cocos-frame.ts';
import { type BindingSource, type NumberBindingOptions, ViewBindings } from './view-bindings.ts';
import type { MotionOptions, PressOptions, ViewMotion } from './view-motion';

const { ccclass } = _decorator;

/** 持有组件生命周期作用域的 Creator 基类。子类在 onReady 初始化，在 onDispose 收尾。 */
@ccclass('forge.ForgeComponent')
export class ForgeComponent extends Component {
    private _scope: Scope | null = null;
    private _bindings?: ViewBindings;

    /** 组件的作用域，将与节点同寿命的资源和监听登记在这里。 */
    protected get scope(): Scope {
        if (this._scope === null || this._scope.disposed) {
            this._scope = new Scope(`comp:${this.node.name}`);
        }
        return this._scope;
    }

    /** 常规组件随节点释放，ForgeView 随本次窗口会话释放。 */
    protected get bindingScope(): ScopeContract {
        return this.scope;
    }

    /** 允许窗口在交互结束后继续持有退场需要的图像。 */
    protected get bindingVisualScope(): ScopeContract {
        return this.bindingScope;
    }

    /** 由窗口接入会话的输入锁。 */
    protected get bindingInputLocked(): boolean {
        return false;
    }

    private get bindings(): ViewBindings {
        const owner = this.bindingScope;
        if (this._bindings?.owner === owner) return this._bindings;
        const bindings = new ViewBindings(owner, this.bindingVisualScope, (step) =>
            onCocosFrame('update', () => step(game.deltaTime * 1000), owner),
        );
        owner.onDispose(() => {
            if (this._bindings === bindings) this._bindings = undefined;
        });
        return (this._bindings = bindings);
    }

    /** 与当前绑定共用帧驱动的动效，可通过 setPolicy 调整播放速度和画质。 */
    protected get motion(): ViewMotion {
        return this.bindings.motion;
    }

    /** 显示信号或派生文本，内容不变时跳过写入。 */
    protected bindText(label: Label | RichText, source: BindingSource<string | number>): void {
        this.bindings.bindText(label, source);
    }

    /** 让按钮可交互状态跟随数据变化。 */
    protected bindEnabled(button: Button, source: BindingSource<boolean>): void {
        this.bindings.bindEnabled(button, source);
    }

    /** 切换节点的 active 状态。 */
    protected bindVisible(node: Node, source: BindingSource<boolean>): void {
        this.bindings.bindVisible(node, source);
    }

    /** 更新 Toggle，不回发用户操作事件。 */
    protected bindSelected(toggle: Toggle, source: BindingSource<boolean>): void {
        this.bindings.bindSelected(toggle, source);
    }

    /** 按 RGBA 比较后写入颜色。 */
    protected bindColor(target: Sprite | Label, source: BindingSource<Color>): void {
        this.bindings.bindColor(target, source);
    }

    /** 绑定只读列表快照，沿用虚拟列表的滚动位置与回收策略。 */
    protected bindList<T>(list: VirtualListHandle<T>, source: BindingSource<readonly T[]>): void {
        this.bindings.bindList(list, source);
    }

    /** 绑定精灵帧键，换图与退场自动管理租约。 */
    protected bindSprite(
        sprite: Sprite,
        source: BindingSource<AssetKey<'SpriteFrame'> | null>,
        assets: AssetCacheContract,
    ): void {
        this.bindings.bindSprite(sprite, source, assets, (target) => isValid(target, true));
    }

    /** 切换语言或主题时更新字体，退场完成后恢复原字体并归还租约。 */
    protected bindFont(label: Label, source: BindingSource<AssetKey<'Font'> | null>, assets: AssetCacheContract): void {
        this.bindings.bindFont(label, source, assets, (target) => isValid(target, true));
    }

    /** 显示 0 到 1 的进度，提供动效选项后平滑更新。 */
    protected bindProgress(bar: ProgressBar, source: BindingSource<number>, options?: MotionOptions): void {
        this.bindings.bindProgress(bar, source, options);
    }

    /** 初值立即显示，之后滚动到新数值，格式化结果不变时跳过写入。 */
    protected bindNumber(label: Label | RichText, source: BindingSource<number>, options?: NumberBindingOptions): void {
        this.bindings.bindNumber(label, source, options);
    }

    /** 关闭时自动解除点击监听，输入锁定时忽略。 */
    protected bindClick(button: Button, handler: () => void): void {
        const node = button.node;
        this.bindingScope.listen<void>(
            (click) => {
                node.on(Button.EventType.CLICK, click);
                return () => {
                    if (isValid(node, true)) node.off(Button.EventType.CLICK, click);
                };
            },
            () => {
                if (!this.bindingInputLocked && button.interactable) handler();
            },
        );
    }

    /** 绑定按压反馈。按钮已配置 Creator 缩放时沿用该过渡，避免两次缩放。 */
    protected bindPress(button: Button, options: PressOptions = {}): void {
        const owner = this.bindingScope;
        const node = button.node;
        let factor = 1;
        let x = 1;
        let y = 1;
        const response = this.motion.bindPress(
            (scale) => {
                if (!isValid(node, true)) return;
                // 布局可能在绑定后才完成。每轮从实际尺寸开始，回弹未结束时再次按下沿用同一基准。
                if (factor === 1) ({ x, y } = node.scale);
                factor = scale;
                node.setScale(x * scale, y * scale, node.scale.z);
            },
            button.transition === Button.Transition.SCALE ? { ...options, scale: 1 } : options,
        );
        const press = () => {
            if (button.enabledInHierarchy && button.interactable && !this.bindingInputLocked) response.press();
        };
        node.on(Node.EventType.TOUCH_START, press);
        node.on(Node.EventType.TOUCH_END, response.release);
        node.on(Node.EventType.TOUCH_CANCEL, response.release);
        node.on(Node.EventType.ACTIVE_IN_HIERARCHY_CHANGED, response.reset);
        owner.onDispose(() => {
            if (!isValid(node, true)) return;
            node.off(Node.EventType.TOUCH_START, press);
            node.off(Node.EventType.TOUCH_END, response.release);
            node.off(Node.EventType.TOUCH_CANCEL, response.release);
            node.off(Node.EventType.ACTIVE_IN_HIERARCHY_CHANGED, response.reset);
        });
    }

    /** Creator 加载组件后调用。子类可使用传入的 scope 注册任务。 */
    protected onReady(_scope: Scope): void {
        /* Overridden by subclasses */
    }

    /** Creator 销毁组件时，在作用域释放前调用，可由子类实现。 */
    protected onDispose(): void {
        /* Overridden by subclasses */
    }

    /** Creator 加载钩子，将初始化交给 onReady。 */
    protected onLoad(): void {
        this.onReady(this.scope);
    }

    /** Creator 销毁钩子，调用 onDispose 后释放组件作用域。 */
    protected onDestroy(): void {
        try {
            this.onDispose();
        } finally {
            const scope = this._scope;
            this._scope = null;
            scope?.dispose();
        }
    }
}
