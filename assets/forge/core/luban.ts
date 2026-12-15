import { ForgeError, forgeInvariant } from './errors.ts';

/** 从 Creator JsonAsset 或原始 JSON 数组取出行数据。格式不符时抛错，sourceName 用于定位配置。 */

export function unwrapLubanJson(assetOrJson: unknown, sourceName = 'luban-json'): unknown[] {
    const raw =
        assetOrJson !== null && typeof assetOrJson === 'object' && 'json' in assetOrJson
            ? (assetOrJson as { readonly json: unknown }).json
            : assetOrJson;
    forgeInvariant(
        Array.isArray(raw),
        'FORGE_LUBAN_JSON_INVALID',
        `Expected Luban JSON array for "${sourceName}", received ${typeof raw}`,
        { sourceName },
    );
    return raw;
}

/** 在纯 TypeScript 中将行数组或 JsonAsset 转成 Luban 表实例。可用 table.get(id) 按键查询，适合 ViewModel 单测。 */
export function parseLubanTable<TTable>(
    TableCtor: new (json: unknown[]) => TTable,
    assetOrJson: unknown,
    sourceName = TableCtor.name || 'LubanTable',
): TTable {
    return new TableCtor(unwrapLubanJson(assetOrJson, sourceName));
}

/** 按键取出必须存在的配置行。缺失时抛 FORGE_CONFIG_NOT_FOUND 并带上表名与键。允许缺行时直接使用表的 get。 */
export function requireLubanRow<TKey, TRow>(
    table: { get(key: TKey): TRow | undefined },
    key: TKey,
    tableName = table.constructor?.name || 'LubanTable',
): TRow {
    const row = table.get(key);
    if (row === undefined) {
        throw new ForgeError('FORGE_CONFIG_NOT_FOUND', `Missing row "${String(key)}" in "${tableName}"`, {
            tableName,
            key,
        });
    }
    return row;
}
