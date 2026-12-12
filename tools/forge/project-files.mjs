import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

/** 仅缺少项目配置的独立脚本检查从目录推断域，正式项目始终服从显式分包声明。 */
export function featureDomains(layout, codeDirectories = []) {
    return new Set(
        layout?.features
            ? Object.keys(layout.features).map((path) => path.slice('assets/code/'.length))
            : codeDirectories.filter((name) => name !== 'shared'),
    );
}

export async function codeDirectories(root) {
    try {
        const entries = await readdir(resolve(root, 'assets/code'), { withFileTypes: true });
        return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

/** 在扫描路径或生成脚本之前检查配置边界，代码分包与资源分包可以独立命名。 */
export function layoutIssue(layout) {
    const names = new Set();
    for (const [prefix, bundles] of [
        ['assets/code/', layout?.features],
        ['assets/res/', layout?.resourceBundles],
    ]) {
        if (bundles === undefined) continue;
        if (!bundles || typeof bundles !== 'object' || Array.isArray(bundles))
            return 'Expected a bundle map for ' + prefix;
        for (const [path, name] of Object.entries(bundles)) {
            const domain = path.slice(prefix.length);
            if (
                !path.startsWith(prefix) ||
                !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(domain) ||
                /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(domain) ||
                path === 'assets/code/shared'
            )
                return 'Expected a single lowercase kebab-case domain under ' + prefix + ', got ' + path;
            if (typeof name !== 'string' || !name.trim() || names.has(name) || name === 'main')
                return 'Expected a unique nonempty bundle name for ' + path;
            names.add(name);
        }
    }
    if (layout?.defaultDomain !== undefined && !featureDomains(layout).has(layout.defaultDomain))
        return 'layout.defaultDomain must match a domain in layout.features.';
}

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
