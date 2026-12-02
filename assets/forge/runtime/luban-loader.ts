import type { AssetCacheContract, AssetKey, ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors';
import { parseLubanTable, unwrapLubanJson } from '../core/luban';

/**
 * Acquires a single Luban `JsonAsset` table attached to `owner` Scope (ideal for lazy feature bundles).
 */
export async function acquireLubanTable<TTable>(
    assets: AssetCacheContract,
    key: AssetKey<'JsonAsset'>,
    TableCtor: new (json: unknown[]) => TTable,
    owner: ScopeContract,
): Promise<TTable> {
    const lease = await assets.acquire(key, owner);
    return parseLubanTable(TableCtor, lease.asset, key.id);
}

/**
 * Acquires a group of Luban `JsonAsset` tables in parallel and constructs a Luban `Tables` container
 * (automatically running `resolve(tables)` for cross-table `ref` fields).
 */
export async function acquireLubanTables<TTables>(
    assets: AssetCacheContract,
    keysByFile: Readonly<Record<string, AssetKey<'JsonAsset'>>>,
    TablesCtor: new (loader: (file: string) => unknown) => TTables,
    owner: ScopeContract,
): Promise<TTables> {
    const entries = Object.entries(keysByFile);
    const loaded = new Map<string, unknown[]>();
    await Promise.all(
        entries.map(async ([file, key]) => {
            const lease = await assets.acquire(key, owner);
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
}
