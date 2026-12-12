import { readFile } from 'node:fs/promises';
import { walkFiles } from './project-files.mjs';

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

export const IMPORTER_TO_ASSET_KIND = Object.freeze({
    prefab: 'Prefab',
    'sprite-frame': 'SpriteFrame',
    'sprite-atlas': 'SpriteAtlas',
    texture: 'Texture2D',
    json: 'JsonAsset',
    'audio-clip': 'AudioClip',
    'spine-data': 'SkeletonData',
});

export async function scanAssetMetadata(assetsDir) {
    const assets = new Map();
    for (const metaPath of await walkFiles(assetsDir, '.meta')) {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        const sourcePath = metaPath.slice(0, -'.meta'.length);
        function register(entry, subKey) {
            if (entry.uuid) {
                const duplicate = assets.get(entry.uuid);
                if (duplicate)
                    throw Object.assign(
                        Error(`Duplicate UUID ${entry.uuid} in ${duplicate.sourcePath}.meta and ${metaPath}`),
                        { code: 'FORGE_ASSET_UUID_DUPLICATE' },
                    );
                assets.set(entry.uuid, {
                    sourcePath,
                    importer: entry.importer,
                    isBundle: entry.userData?.isBundle === true,
                    isSubAsset: subKey !== undefined,
                    subKey,
                });
            }
            for (const [key, child] of Object.entries(entry.subMetas ?? {})) {
                if (child && typeof child === 'object') register(child, key);
            }
        }
        register(meta);
    }
    return assets;
}
