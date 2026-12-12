import { _decorator, Component } from 'cc';
import { Scope } from '../core/scope';

const { ccclass } = _decorator;

/** 持有组件生命周期作用域的 Creator 基类。子类在 onReady 初始化，在 onDispose 收尾。 */
@ccclass('forge.ForgeComponent')
export class ForgeComponent extends Component {
    private _scope: Scope | null = null;

    /** 组件的作用域，将与节点同寿命的资源和监听登记在这里。 */
    protected get scope(): Scope {
        if (this._scope === null || this._scope.disposed) {
            this._scope = new Scope(`comp:${this.node.name}`);
        }
        return this._scope;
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
