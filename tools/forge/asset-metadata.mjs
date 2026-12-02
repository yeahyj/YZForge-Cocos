import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Decodes Cocos Creator 3.8 22/23-char compressed script/asset UUIDs to standard 36-char UUIDs.
 */
export function decodeUuid(input) {
    if (typeof input !== 'string' || (input.length !== 22 && input.length !== 23)) {
        return input;
    }
    const prefixLen = input.length === 22 ? 2 : 5;
    let hex = input.slice(0, prefixLen);
    if (!/^[0-9a-fA-F]+$/.test(hex)) {
        return input;
    }
    for (let i = prefixLen; i + 1 < input.length; i += 2) {
        const a = BASE64_CHARS.indexOf(input[i]);
        const b = BASE64_CHARS.indexOf(input[i + 1]);
        if (a < 0 || b < 0) return input;
        hex += (a >> 2).toString(16) + (((a & 3) << 2) | (b >> 4)).toString(16) + (b & 15).toString(16);
    }
    return hex.length === 32
        ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toLowerCase()
        : input;
}

/**
 * Encodes a standard 36-char UUID into Cocos Creator 3.8 23-char compressed `__type__` format.
 */
export function encodeUuid(uuid) {
    const clean = String(uuid).replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(clean)) {
        throw new Error(`Invalid UUID for compression: ${uuid}`);
    }
    let out = clean.slice(0, 5);
    for (let i = 5; i < 32; i += 3) {
        const h0 = parseInt(clean[i], 16);
        const h1 = parseInt(clean[i + 1], 16);
        const h2 = parseInt(clean[i + 2], 16);
        const a = (h0 << 2) | (h1 >> 2);
        const b = ((h1 & 3) << 4) | h2;
        out += BASE64_CHARS[a] + BASE64_CHARS[b];
    }
    return out;
}

/**
 * Deterministic 22-char Creator-compatible `fileId` generator derived from a stable blueprint ID.
 */
export function deterministicFileId(seed) {
    const digest = createHash('sha256').update(String(seed)).digest();
    let out = '';
    for (let i = 0; i < 22; i++) {
        out += BASE64_CHARS[digest[i] & 63];
    }
    return out;
}

export const IMPORTER_TO_ASSET_KIND = Object.freeze({
    prefab: 'Prefab',
    'sprite-frame': 'SpriteFrame',
    'sprite-atlas': 'SpriteAtlas',
    texture: 'Texture2D',
    json: 'JsonAsset',
    'audio-clip': 'AudioClip',
    'spine-data': 'SkeletonData',
});

async function walkFiles(dir, suffix) {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
    const results = [];
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...(await walkFiles(full, suffix)));
        } else if (!suffix || entry.name.endsWith(suffix)) {
            results.push(full);
        }
    }
    return results;
}

/**
 * Read-only scan of all `.meta` files under `assetsDir`. Never modifies any file.
 */
export async function scanAssetMetadata(assetsDir) {
    const metaFiles = await walkFiles(assetsDir, '.meta');
    const byUuid = new Map();
    const scriptsByUuid = new Map();
    const bundles = [];

    for (const metaPath of metaFiles) {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        const sourcePath = metaPath.slice(0, -'.meta'.length);
        if (meta.uuid) {
            const record = {
                uuid: meta.uuid,
                sourcePath,
                metaPath,
                importer: meta.importer ?? '',
                isBundle: meta.userData?.isBundle === true,
                bundleName: meta.userData?.bundleName ?? basename(sourcePath),
                subMetas: meta.subMetas ?? {},
            };
            byUuid.set(meta.uuid, record);
            if (record.isBundle) {
                bundles.push(record);
            }
            if (meta.importer === 'typescript' && sourcePath.endsWith('.ts')) {
                try {
                    const code = await readFile(sourcePath, 'utf8');
                    const ccMatch = /@ccclass\(\s*['"]([^'"]+)['"]\s*\)/.exec(code);
                    const classMatch = /export\s+(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/.exec(code);
                    scriptsByUuid.set(meta.uuid, {
                        uuid: meta.uuid,
                        compressedUuid: encodeUuid(meta.uuid),
                        sourcePath,
                        ccclassName: ccMatch?.[1] ?? classMatch?.[1] ?? basename(sourcePath, '.ts'),
                        exportedClass: classMatch?.[1] ?? basename(sourcePath, '.ts'),
                    });
                } catch {
                    /* Source file may be absent for external meta only. */
                }
            }
        }

        const registerSubs = (subs, prefix) => {
            for (const [subKey, subVal] of Object.entries(subs ?? {})) {
                if (!subVal || typeof subVal !== 'object') continue;
                const subName = subVal.displayName ?? subVal.name ?? subKey;
                if (subVal.uuid) {
                    byUuid.set(subVal.uuid, {
                        uuid: subVal.uuid,
                        sourcePath,
                        metaPath,
                        importer: subVal.importer ?? '',
                        subKey,
                        subSuffix: `${prefix}/${subName}`,
                        isSubAsset: true,
                    });
                }
                registerSubs(subVal.subMetas, `${prefix}/${subName}`);
            }
        };
        registerSubs(meta.subMetas, '');
    }

    return { byUuid, scriptsByUuid, bundles };
}
