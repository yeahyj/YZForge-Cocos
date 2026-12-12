import { ForgeError, type Scope } from '@forge/core';
import type { FeatureBundleInstaller, ScopeContract, UIManagerContract } from '@forge/contracts';
import { BundleViews, type ViewRegistrar } from './window-bundles.ts';

const installing = new WeakMap<ScopeContract, ViewRegistrar>();

/** 保留切片声明的 ctx.ui 用法，跨异步安装时根据所属分包作用域取回精确批次。 */
export function featureViews<TNode>(scope: ScopeContract, ui: ViewRegistrar<TNode>): ViewRegistrar<TNode> {
    return (installing.get(scope) as ViewRegistrar<TNode> | undefined) ?? ui;
}

/** 为应用或单次登录创建注册入口，分包安装和注册句柄随所属作用域一起结束。 */
export function featureRegistrar(owner: Scope, ui: Pick<UIManagerContract, 'registerBundleLoader'>) {
    return function registerFeature<C>(
        prefix: string,
        load: () => Promise<FeatureBundleInstaller<C>>,
        context: (scope: Scope, views: ViewRegistrar) => C,
    ): void {
        if (owner.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', owner.label);
        owner.own(ui.registerBundleLoader(prefix, createFeatureLoader(owner, prefix + 'views', load, context)));
    };
}

const standalone: ViewRegistrar = {
    register() {
        throw new ForgeError('FORGE_UI_VIEW_NOT_REGISTERED', 'Standalone loader has no UI registration target');
    },
};

/** 为同一分包合并并发加载，安装失败或应用关闭时收回全部注册。 */
export function createFeatureLoader<C>(
    owner: Scope,
    label: string,
    load: () => Promise<FeatureBundleInstaller<C>>,
    context: (scope: Scope, views: ViewRegistrar) => C,
): (views?: ViewRegistrar) => Promise<void> {
    const installed = new WeakMap<object, Promise<void>>();
    return (views = standalone) => {
        if (owner.disposed) return Promise.reject(new ForgeError('FORGE_SCOPE_DISPOSED', label));
        const registration = views instanceof BundleViews ? views.registration : views;
        const previous = installed.get(registration);
        if (previous) return previous;
        const scope = owner.child(label);
        const rollback = () => {
            if (installed.get(registration) === pending) installed.delete(registration);
            scope.dispose();
        };
        const task = Promise.resolve()
            .then(() => {
                if (scope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', label);
                return load();
            })
            .then((entry) => {
                if (scope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', label);
                const install = () => entry.install(context(scope, views));
                if (views === standalone) return install();
                installing.set(scope, views);
                if (!(views instanceof BundleViews)) return install();
                views.onRollback(rollback);
                return views.invoke(install);
            });
        const pending = scope.guardAsync(task).catch((error: unknown) => {
            rollback();
            throw error;
        });
        installed.set(registration, pending);
        return pending;
    };
}
