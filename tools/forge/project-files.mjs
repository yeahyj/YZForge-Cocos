import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export const FEATURE_BUNDLE_DOMAINS = new Set(['lobby', 'battle']);
export async function walkFiles(dir, suffix) {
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

export async function computeDirectoryBytes(dir, excludeFilter) {
    let total = 0;
    for (const file of await walkFiles(dir)) {
        if (file.endsWith('.meta')) continue;
        if (excludeFilter && excludeFilter(file)) continue;
        const st = await stat(file);
        total += st.size;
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
