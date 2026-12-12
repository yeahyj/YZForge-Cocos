import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export const FEATURE_BUNDLE_DOMAINS = new Set(['lobby', 'battle']);
export async function walkFiles(dir, suffix, directories) {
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
            directories?.push(full);
            results.push(...(await walkFiles(full, suffix, directories)));
        } else if (!suffix || entry.name.endsWith(suffix)) {
            results.push(full);
        }
    }
    return results;
}

export async function computeDirectoryBytes(dir, excludeFilter) {
    const files = (await walkFiles(dir)).filter((file) => !file.endsWith('.meta') && !excludeFilter?.(file));
    let total = 0;
    for (let offset = 0; offset < files.length; offset += 32) {
        const stats = await Promise.all(files.slice(offset, offset + 32).map((file) => stat(file)));
        for (const item of stats) total += item.size;
    }
    return total;
}

export async function readForgeProjectConfig(root) {
    const cfgPath = resolve(root, 'forge.config.json');
    try {
        return JSON.parse(await readFile(cfgPath, 'utf8'));
    } catch (err) {
        if (err.code === 'ENOENT') return {};
        throw err;
    }
}
