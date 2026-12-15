import type { AssetCacheContract, AssetKey, ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors.ts';
import { parseLubanTable, unwrapLubanJson } from '../core/luban.ts';

/**
 * 异步取得单张 Luban 表。依次传资源缓存、JsonAsset 键、生成的表类和作用域，拿到实例后可用 get(id) 查询。
 * @param assets 当前项目正在使用的共享资源缓存。
 * @param key 配表所在资源分包的 JsonAsset 键。
 * @param TableCtor Luban 生成的单表类，例如 TbShopItems。
 * @param owner 持有配置资源的作用域。
 * @returns 已解析的表实例。
 *
 * @example
 * ```ts
 * const items = await acquireLubanTable(assets, LobbyAssets.shopItemsTable, TbShopItems, scope);
 * const pack = items.get(1002); // 找不到时返回 undefined
 * const allItems = items.getDataList(); // 按表中顺序遍历
 * ```
 */
export async function acquireLubanTable<TTable>(
    assets: AssetCacheContract,
    key: AssetKey<'JsonAsset'>,
    TableCtor: new (json: unknown[]) => TTable,
    owner: ScopeContract,
): Promise<TTable> {
    const lease = await assets.acquire(key, owner);
    try {
        return parseLubanTable(TableCtor, lease.asset, key.id);
    } catch (error) {
        lease.release();
        throw error;
    }
}

/** 并行取得一组表并创建生成的 Tables 容器，自动绑定跨表引用。映射的键要与 Luban 生成的加载文件名一致，资源归 owner 所有。 */
export async function acquireLubanTables<TTables>(
    assets: AssetCacheContract,
    keysByFile: Readonly<Record<string, AssetKey<'JsonAsset'>>>,
    TablesCtor: new (loader: (file: string) => unknown) => TTables,
    owner: ScopeContract,
): Promise<TTables> {
    const entries = Object.entries(keysByFile);
    const batch = owner.child('luban-tables');
    try {
        const loaded = new Map<string, unknown[]>();
        await Promise.all(
            entries.map(async ([file, key]) => {
                const lease = await assets.acquire(key, batch);
                loaded.set(file, unwrapLubanJson(lease.asset, key.id));
            }),
        );
        return new TablesCtor((file: string) => {
            const rows = loaded.get(file);
            if (!rows) {
                throw new ForgeError(
                    'FORGE_LUBAN_TABLE_UNREGISTERED',
                    `Missing AssetKey mapping for Luban file "${file}"`,
                    {
                        file,
                    },
                );
            }
            return rows;
        });
    } catch (error) {
        batch.dispose();
        throw error;
    }
}
