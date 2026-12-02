import { ForgeError, forgeInvariant } from './errors';

/**
 * Zero-Engine Luban (`typescript-json`) Runtime Helpers.
 *
 * - Validates external JSON payload shape once at the asset boundary (`unwrapLubanJson`).
 * - Supports both standalone table loading (`parseLubanTable(TbShopItems, asset)`) for lazy
 *   per-bundle tables and grouped `Tables` loading with cross-table `_ref` resolution.
 */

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

export function parseLubanTable<TTable>(
    TableCtor: new (json: unknown[]) => TTable,
    assetOrJson: unknown,
    sourceName = TableCtor.name || 'LubanTable',
): TTable {
    return new TableCtor(unwrapLubanJson(assetOrJson, sourceName));
}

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
