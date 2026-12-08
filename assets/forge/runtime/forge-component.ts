import { _decorator, Component } from 'cc';
import { Scope } from '../core/scope';

const { ccclass } = _decorator;

/**
 * Cocos Creator 3.8.8 Managed Component Base Class (1 @ccclass Component per script file).
 * Owns a synchronous Scope for the component lifetime.
 */
@ccclass('forge.ForgeComponent')
export class ForgeComponent extends Component {
    private _scope: Scope | null = null;

    protected get scope(): Scope {
        if (this._scope === null || this._scope.disposed) {
            this._scope = new Scope(`comp:${this.node.name}`);
        }
        return this._scope;
    }

    protected onReady(_scope: Scope): void {
        /* Overridden by subclasses */
    }

    protected onDispose(): void {
        /* Overridden by subclasses */
    }

    protected onLoad(): void {
        this.onReady(this.scope);
    }

    protected onDestroy(): void {
        this.onDispose();
        if (this._scope !== null) {
            const s = this._scope;
            this._scope = null;
            s.dispose();
        }
    }
}
