import type { Constructor, Node } from 'cc';
import type {
    AssetCacheContract,
    AssetKey,
    ScopeContract,
    UIManagerContract,
    ViewCachePolicy,
    ViewKey,
} from '../contracts';
import { ForgeView, createCocosPrefabViewFactory } from './cocos-bridge';
import { acquireLubanTable } from './luban-loader';

interface ViewContext {
    readonly scope: ScopeContract;
    readonly ui: UIManagerContract<Node>;
    readonly assets: AssetCacheContract;
}
type TableMap = Record<string, readonly [AssetKey<'JsonAsset'>, new (rows: unknown[]) => unknown]>;
type Loaded<T extends TableMap> = { readonly [K in keyof T]: InstanceType<T[K][1]> };
type ViewData<V extends { onMount(...args: never[]): void }> = Parameters<V['onMount']>[1];
interface SliceView<
    C extends ViewContext,
    P,
    R,
    L extends 'page' | 'popup',
    T extends TableMap,
    V extends ForgeView<P, R>,
> {
    key: ViewKey<P, R, L>;
    prefab: AssetKey<'Prefab'>;
    component: Constructor<V>;
    cache?: ViewCachePolicy;
    tables?: T;
    tests?: readonly string[];
    prepare(
        context: C,
        params: P,
        tables: Loaded<T>,
        scope: ScopeContract,
    ): NoInfer<ViewData<V>> | Promise<NoInfer<ViewData<V>>>;
}

function declareView<
    C extends ViewContext,
    P,
    R,
    L extends 'page' | 'popup',
    T extends TableMap,
    V extends ForgeView<P, R>,
>(view: SliceView<C, P, R, L, T, V>) {
    const entries = Object.entries<TableMap[string]>(view.tables ?? {});
    return {
        key: view.key,
        register(ctx: C) {
            return ctx.ui.register<P, R, L, ViewData<V>>({
                key: view.key,
                prefab: view.prefab,
                cachePolicy: view.cache,
                createView: createCocosPrefabViewFactory<P, R, V>(view.component),
                prepare(scope, params) {
                    if (!entries.length) return view.prepare(ctx, params, {} as Loaded<T>, scope);
                    return Promise.all(
                        entries.map(
                            async ([name, [key, ctor]]) =>
                                [name, await acquireLubanTable(ctx.assets, key, ctor, scope)] as const,
                        ),
                    ).then((loaded) => {
                        if (scope.disposed) throw new Error('View preparation cancelled');
                        return view.prepare(ctx, params, Object.fromEntries(loaded) as Loaded<T>, scope);
                    });
                },
            });
        },
    };
}

export function definePage<C extends ViewContext, P, R, T extends TableMap, V extends ForgeView<P, R>>(
    view: SliceView<C, P, R, 'page', T, V>,
) {
    return declareView(view);
}

export function definePopup<C extends ViewContext, P, R, T extends TableMap, V extends ForgeView<P, R>>(
    view: SliceView<C, P, R, 'popup', T, V>,
) {
    return declareView(view);
}

export function registerViews<C extends ViewContext>(
    ctx: C,
    views: readonly { register(context: C): { dispose(): void } }[],
): void {
    const registrations = ctx.scope.child('view-registrations');
    try {
        for (const view of views) registrations.own(view.register(ctx));
    } catch (error) {
        registrations.dispose();
        throw error;
    }
}
