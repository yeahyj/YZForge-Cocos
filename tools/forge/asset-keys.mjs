import { relative, extname } from 'node:path';
import { toPosixPath } from './diagnostics.mjs';
import { IMPORTER_TO_ASSET_KIND, scanAssetMetadata } from './asset-metadata.mjs';

/**
 * Generates lightweight `AssetKey` registry constants from `.meta` files inside a bundle directory.
 */
export async function generateBundleAssetKeys(bundleDir, bundleName, constName = 'BundleAssets') {
    const assets = await scanAssetMetadata(bundleDir);
    const entries = [];
    for (const item of assets.values()) {
        if (item.isBundle) continue;
        if (item.importer === 'image' || item.importer === 'texture') continue;
        const assetKind = IMPORTER_TO_ASSET_KIND[item.importer];
        if (!assetKind) continue;
        const rel = toPosixPath(relative(bundleDir, item.sourcePath));
        const noExt = rel.slice(0, rel.length - extname(rel).length);
        const runtimePath = item.isSubAsset && item.importer === 'sprite-frame' ? `${noExt}/spriteFrame` : noExt;
        const logicalId = `${bundleName}:${noExt}${item.isSubAsset && item.subKey !== 'f9941' ? '/' + item.subKey : ''}`;
        const propKey = noExt.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/^[^a-zA-Z]+/, '');
        entries.push({ propKey, logicalId, bundleName, runtimePath, assetKind });
    }
    entries.sort((a, b) => a.propKey.localeCompare(b.propKey));

    const lines = entries.map(
        (e) =>
            `    ${e.propKey}: defineAssetKey(${JSON.stringify(e.logicalId)}, ${JSON.stringify(e.bundleName)}, ${JSON.stringify(e.runtimePath)}, ${JSON.stringify(e.assetKind)}),`,
    );

    return {
        entries,
        source: `import { defineAssetKey } from '@forge/contracts';\n\nexport const ${constName} = Object.freeze({\n${lines.join('\n')}\n});\n`,
    };
}
