import type { Constructor, Node } from 'cc';
import type {
    AssetCacheContract,
    AssetKey,
    ScopeContract,
    UIManagerContract,
    ViewCachePolicy,
    ViewKey,
} from '../contracts';
import { ForgeView, createCocosPrefabViewFactory } from './cocos-bridge.ts';
import { acquireLubanTable } from './luban-loader.ts';
import { featureViews } from './feature-loader.ts';

/** 注册切片视图所需的公共上下文。 */
interface ViewContext {
    /** 持有注册和相关任务的作用域。 */
    readonly scope: ScopeContract;
    /** 负责注册、打开和关闭窗口的管理器。 */
    readonly ui: UIManagerContract<Node>;
    /** 用于加载配置表及窗口资源的缓存。 */
    readonly assets: AssetCacheContract;
}
/** 窗口依赖的配置表清单。将自定义属性名映射为资源键和 Luban 表构造器。 */
type TableMap = Record<string, readonly [AssetKey<'JsonAsset'>, new (rows: unknown[]) => unknown]>;
/** 将表清单里的每个名字映射为相应的已加载强类型表实例。 */
type Loaded<T extends TableMap> = { readonly [K in keyof T]: InstanceType<T[K][1]> };
/** 从视图的 onMount 参数推断 prepare 应返回的数据类型。 */
type ViewData<V extends { onMount(...args: never[]): void }> = Parameters<V['onMount']>[1];
/** 页面或弹窗的声明。将共享键、预制体、组件和准备逻辑放在同一处。 */
interface SliceView<
    C extends ViewContext,
    P,
    R,
    L extends 'page' | 'popup',
    T extends TableMap,
    V extends ForgeView<P, R>,
> {
    /** 共享的页面或弹窗键。 */
    key: ViewKey<P, R, L>;
    /** 包含根视图组件的预制体资源键。 */
    prefab: AssetKey<'Prefab'>;
    /** 实际挂在预制体根节点上的视图类。 */
    component: Constructor<V>;
    /** 可选的关闭后实例缓存策略。 */
    cache?: ViewCachePolicy;
    /** 视图所需单表，按属性名传给 prepare。 */
    tables?: T;
    /** 与此视图关联的测试文件路径，供项目工具定位。 */
    tests?: readonly string[];
    /** 在挂载前创建 ViewModel 或装配其他依赖。返回值交给视图，可使用传入的作用域管理资源。 */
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
        /** 调用方打开此窗口使用的共享视图键。 */
        key: view.key,
        /** 将本声明安装到指定 UI 管理器，返回可撤销注册的句柄。 */
        register(ctx: C) {
            return featureViews(ctx.scope, ctx.ui).register<P, R, L, ViewData<V>>({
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

/** 声明一个 page 层页面。指定共享键、预制体和组件，用 prepare 生成 onBind 所需数据，然后在分包入口调用 registerViews。 */
export function definePage<C extends ViewContext, P, R, T extends TableMap, V extends ForgeView<P, R>>(
    view: SliceView<C, P, R, 'page', T, V>,
) {
    return declareView(view);
}

/**
 * 声明一个 popup 层弹窗。prepare 的返回值会传给视图的 onBind，视图通过 session.finish(value) 返回选择。
 *
 * @example
 * ```ts
 * const shop = definePopup({
 *     key: LobbyShopPopupKey,
 *     prefab: LobbyAssets.shopPrefab,
 *     component: LobbyShopPopup,
 *     tables: { shopTable: [LobbyAssets.shopItemsTable, TbShopItems] },
 *     prepare({ account, toasts }: LobbyViewContext, _params, { shopTable }) {
 *         return { account, toasts, shopTable };
 *     },
 * });
 * registerViews(ctx, [shop]);
 * ```
 */
export function definePopup<C extends ViewContext, P, R, T extends TableMap, V extends ForgeView<P, R>>(
    view: SliceView<C, P, R, 'popup', T, V>,
) {
    return declareView(view);
}

/** 在分包上下文注册一组页面和弹窗。注册随 ctx.scope 清理，中途失败会撤销本次已注册的视图。 */
export function registerViews<C extends ViewContext>(
    ctx: C,
    views: readonly { register: (context: NoInfer<C>) => { dispose(): void } }[],
): void {
    const registrations = ctx.scope.child('view-registrations');
    try {
        for (const view of views) registrations.own(view.register(ctx));
    } catch (error) {
        registrations.dispose();
        throw error;
    }
}
