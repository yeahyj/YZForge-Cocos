import type { Disposable, OpenOptions, NavigationResult, ScopeContract, ViewKey } from '../contracts';
import { ForgeError, assertSyncValue, forgeInvariant } from '../core/errors.ts';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';
import { openInternal } from './window-opening.ts';

export type { NavigationResult, PageEntry } from '../contracts';

/** 与现有窗口共用一份生命周期和页面历史，外部入口只接受显式注册的路由。 */
export class Navigation<TNode extends RuntimeNode> {
    private readonly links = new Map<string, (input: unknown) => Promise<NavigationResult<unknown>>>();

    /** 使用当前管理器的唯一窗口栈。 */
    constructor(private readonly stack: WindowStackState<TNode>) {}

    /** 打开页面并在入场完成时交付关闭结果的等待句柄。 */
    async navigate<P, R>(key: ViewKey<P, R, 'page'>, params: P, options?: OpenOptions): Promise<NavigationResult<R>> {
        let entered!: (instanceId: number) => void;
        const ready = new Promise<number>((resolve) => {
            entered = resolve;
        });
        // 与 open 共用最终结果，等待请求作用域和调用方的取消监听都收回后才交付。
        const result = openInternal(this.stack, key, params, options, entered);
        return Promise.race([result, ready.then((instanceId) => ({ status: 'ready' as const, instanceId, result }))]);
    }

    /** 声明外部路由，输入解码通过后才开始懒加载。作用域结束后自动撤销并关闭所属页面。 */
    registerLink<P, R>(
        name: string,
        key: ViewKey<P, R, 'page'>,
        decode: (input: unknown) => NoInfer<P>,
        owner: ScopeContract,
    ): Disposable {
        forgeInvariant(!this.stack.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Link owner is disposed');
        forgeInvariant(
            name.trim() && !this.links.has(name),
            'FORGE_UI_LINK_INVALID',
            'Expected a unique, non-empty link name',
        );
        const route = async (input: unknown): Promise<NavigationResult<unknown>> => {
            let params: P;
            try {
                params = assertSyncValue(decode(input), 'ui.openLink');
            } catch {
                return { status: 'failed', error: new ForgeError('FORGE_UI_LINK_INVALID', 'Invalid link parameters') };
            }
            if (this.links.get(name) !== route) return { status: 'cancelled' };
            return this.navigate(key, params, { owner });
        };
        const dispose = () => {
            if (this.links.get(name) !== route) return;
            this.links.delete(name);
            detach();
            detachRoot();
        };
        const detach = owner.onDispose(dispose);
        const detachRoot = this.stack.rootScope.onDispose(dispose);
        this.links.set(name, route);
        return { dispose };
    }

    /** 解析单个已登记路由，拒绝外部传入的其他标识。 */
    async openLink(name: string, input: unknown): Promise<NavigationResult<unknown>> {
        const route = this.links.get(name);
        if (!route) return { status: 'failed', error: new ForgeError('FORGE_UI_LINK_UNKNOWN', 'Unknown link') };
        return route(input);
    }
}
