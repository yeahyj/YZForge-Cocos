import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { decodeUuid } from './asset-metadata.mjs';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { walkFiles } from './project-files.mjs';

function expand(id) {
    const [base, ...suffix] = id.split('@');
    return [decodeUuid(base), ...suffix].join('@');
}

// Creator 的压缩清单用数字索引，调试清单和合包也会直接使用 UUID。
export async function auditResourceFiles({ directory, path, config, resource }, nonempty, root, buildDir) {
    const diagnostics = [];
    const missing = (message) =>
        diagnostics.push(
            createDiagnostic('FORGE_BUILD_RESOURCE_MISSING', resource.name + ': ' + message, {
                root,
                file: resolve(buildDir, path, config),
            }),
        );
    const { uuids, packs = {}, redirect = [], versions = {}, paths = {}, types = [] } = resource;
    if (!Array.isArray(uuids) || !uuids.length || uuids.some((id) => typeof id !== 'string' || !id)) {
        missing('Expected a nonempty Creator asset inventory');
        return diagnostics;
    }
    const ids = uuids.map(expand);
    const lookup = (key) => (typeof key === 'number' ? ids[key] : typeof key === 'string' ? expand(key) : undefined);
    const pairs = (source = []) => {
        if (!Array.isArray(source) || source.length % 2) throw Error('Invalid version or redirect list');
        const map = new Map();
        for (let i = 0; i < source.length; i += 2) {
            const id = lookup(source[i]);
            if (!id) throw Error('Invalid UUID index');
            map.set(id, source[i + 1]);
        }
        return map;
    };
    try {
        const redirects = pairs(redirect);
        const hashes = pairs(versions.import);
        const natives = pairs(versions.native);
        const packed = new Set();
        const imports = new Set();
        for (const [pack, members] of Object.entries(packs)) {
            if (!Array.isArray(members) || members.some((key) => !lookup(key))) throw Error('Invalid pack ' + pack);
            imports.add(expand(pack));
            for (const key of members) packed.add(lookup(key));
        }
        const prefix = (base, id, versions) =>
            path + '/' + base + '/' + id.slice(0, 2) + '/' + id + (versions.has(id) ? '.' + versions.get(id) : '');
        const nativeStems = new Set();
        const nativeBase = resource.nativeBase || 'native';
        for (const file of nonempty)
            if (file.startsWith(path + '/' + nativeBase + '/')) nativeStems.add(file.replace(/\.[^./]+$/, ''));
        const catalog = new Map();
        for (const [key, entry] of Object.entries(paths)) {
            const id = lookup(/^\d+$/.test(key) ? Number(key) : key);
            if (!id || !Array.isArray(entry)) throw Error('Invalid asset path ' + key);
            catalog.set(entry[0], id);
            const type = types[entry[1]] ?? entry[1];
            if (
                !redirects.has(id) &&
                ['cc.ImageAsset', 'cc.AudioClip'].includes(type) &&
                !nativeStems.has(prefix(nativeBase, id, natives))
            ) {
                missing('Missing native file for ' + entry[0]);
            }
        }
        for (const id of ids) if (!packed.has(id) && !redirects.has(id)) imports.add(id);
        const extensions = new Map();
        for (const [extension, keys] of Object.entries(resource.extensionMap ?? {})) {
            for (const key of keys) extensions.set(lookup(key), extension);
        }
        for (const id of imports) {
            const file = prefix(resource.importBase || 'import', id, hashes) + (extensions.get(id) ?? '.json');
            if (!nonempty.has(file)) missing('Missing or empty import ' + file);
        }
        // 文件和清单同时遗漏时，按源预制体、配置及其 AssetDB 身份核对。
        const source = resolve(root, directory);
        for (const file of await walkFiles(source)) {
            if (!/\.(?:json|prefab)$/.test(file)) continue;
            const key = toPosixPath(relative(source, file)).replace(/\.[^.]+$/, '');
            const meta = await readFile(file + '.meta', 'utf8')
                .then(JSON.parse)
                .catch(() => null);
            if (!catalog.has(key) || (meta?.uuid && catalog.get(key) !== meta.uuid)) {
                missing('Missing or mismatched bundle path ' + key);
            }
        }
    } catch (error) {
        missing('Invalid Creator resource manifest: ' + error.message);
    }
    return diagnostics;
}
