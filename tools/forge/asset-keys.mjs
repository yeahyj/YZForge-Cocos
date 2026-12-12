import { relative, extname } from 'node:path';
import { stat } from 'node:fs/promises';
import ts from 'typescript';
import { toPosixPath } from './diagnostics.mjs';
import { IMPORTER_TO_ASSET_KIND, scanAssetMetadata } from './asset-metadata.mjs';

/**
 * Generates lightweight `AssetKey` registry constants from `.meta` files inside a bundle directory.
 */
export async function generateBundleAssetKeys(bundleDir, bundleName, constName = 'BundleAssets') {
    if (
        !/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(constName) ||
        ts.stringToToken(constName) <= ts.SyntaxKind.LastFutureReservedWord ||
        ['defineAssetKey', 'Object', 'eval', 'arguments', 'await'].includes(constName)
    )
        throw Object.assign(Error(`Invalid asset registry identifier "${constName}"`), {
            code: 'FORGE_ASSET_KEY_IDENTIFIER',
        });
    if (!(await stat(bundleDir).catch(() => null))?.isDirectory())
        throw Object.assign(Error('Missing bundle directory ' + bundleDir), { code: 'FORGE_ASSET_BUNDLE_MISSING' });
    const assets = await scanAssetMetadata(bundleDir);
    const entries = [];
    const props = new Map();
    for (const item of assets.values()) {
        if (item.isBundle) continue;
        if (item.importer === 'image' || item.importer === 'texture') continue;
        if (!Object.hasOwn(IMPORTER_TO_ASSET_KIND, item.importer)) continue;
        const assetKind = IMPORTER_TO_ASSET_KIND[item.importer];
        const rel = toPosixPath(relative(bundleDir, item.sourcePath));
        const noExt = rel.slice(0, rel.length - extname(rel).length);
        const runtimePath = item.isSubAsset && item.importer === 'sprite-frame' ? `${noExt}/spriteFrame` : noExt;
        const logicalId = `${bundleName}:${noExt}${item.isSubAsset && item.subKey !== 'f9941' ? '/' + item.subKey : ''}`;
        const words = noExt.match(/[\p{L}\p{N}]+/gu);
        const key = words?.map((word, i) => (i ? word[0].toUpperCase() + word.slice(1) : word)).join('');
        const propKey = !key ? noExt : /^\p{L}/u.test(key) ? key : '_' + key;
        if (props.has(propKey))
            throw Object.assign(
                Error(
                    `Asset property "${propKey}" collides for "${props.get(propKey)}" and "${rel}". Rename one asset in Creator.`,
                ),
                { code: 'FORGE_ASSET_KEY_COLLISION' },
            );
        props.set(propKey, rel);
        entries.push({ propKey, logicalId, bundleName, runtimePath, assetKind });
    }
    entries.sort((a, b) => a.propKey.localeCompare(b.propKey, 'en'));

    const lines = entries.map(
        (e) =>
            `    ${JSON.stringify(e.propKey)}: defineAssetKey(${JSON.stringify(e.logicalId)}, ${JSON.stringify(e.bundleName)}, ${JSON.stringify(e.runtimePath)}, ${JSON.stringify(e.assetKind)}),`,
    );

    return {
        entries,
        source: `import { defineAssetKey } from '@forge/contracts';\n\nexport const ${constName} = Object.freeze({\n${lines.join('\n')}\n});\n`,
    };
}
