import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createClient } from './mcp.mjs';
import { createDiagnostic } from './diagnostics.mjs';

const digest = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
const outputId = (file) => file.kind + '/' + basename(file.relPosix);
const optional = async (path) =>
    readFile(path, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });

function assetPath(root, relativePath) {
    if (!/^assets\/(?:res|code)\/(?:[\w-]+\/)+[\w-]+\.(?:json|ts)$/.test(relativePath))
        throw Error('Invalid managed Luban asset path ' + relativePath);
    return resolve(root, relativePath);
}

export async function reconcileOutputs(root, config, planned, write) {
    if (!config.outputManifest) return [];
    const manifestPath = resolve(root, config.outputManifest);
    for (const target of planned) assetPath(root, target.relPosix);
    const raw = await optional(manifestPath);
    const issue = (message) => createDiagnostic('FORGE_LUBAN_OUTPUT_MANIFEST', message, { root, file: manifestPath });
    if (!raw) return write ? [] : [issue('Generate the Luban output manifest')];
    let previous;
    try {
        previous = JSON.parse(raw);
        if (!previous || Array.isArray(previous) || typeof previous !== 'object') throw Error('Expected an object');
    } catch (error) {
        return [issue('Cannot read managed output manifest: ' + error.message)];
    }
    const targets = new Map(planned.map((file) => [outputId(file), file]));
    if (targets.size !== planned.length) return [issue('Duplicate Luban output name')];
    const diagnostics = [];
    const moves = [];
    for (const [id, old] of Object.entries(previous)) {
        if (
            !old?.path ||
            !old.uuid ||
            !old.sha256 ||
            id !== (old.path.endsWith('.json') ? 'json/' : 'typescript/') + basename(old.path)
        ) {
            diagnostics.push(issue('Invalid managed output entry ' + id));
            continue;
        }
        const next = targets.get(id);
        const source = assetPath(root, old.path);
        if (next?.relPosix === old.path) {
            const meta = await optional(source + '.meta');
            if (!meta || JSON.parse(meta).uuid !== old.uuid)
                diagnostics.push(issue('AssetDB identity changed: ' + old.path));
            if (!write && digest(next.content) !== old.sha256)
                diagnostics.push(issue('Regenerate manifest for ' + old.path));
            continue;
        }
        if (!write) {
            diagnostics.push(issue('Obsolete generated path ' + old.path));
            continue;
        }
        const existing = await optional(source);
        const meta = await optional(source + '.meta');
        const destMeta = next && (await optional(next.absPath + '.meta'));
        if (existing === null && meta === null && (!next || (destMeta && JSON.parse(destMeta).uuid === old.uuid)))
            continue;
        if (
            existing === null ||
            !meta ||
            JSON.parse(meta).uuid !== old.uuid ||
            digest(existing) !== old.sha256 ||
            (next && (destMeta || (await optional(next.absPath)) !== null))
        ) {
            diagnostics.push(issue('Conflicting asset at ' + old.path + (next ? ' or ' + next.relPosix : '')));
            continue;
        }
        moves.push({ source: 'db://' + old.path, target: next ? 'db://' + next.relPosix : null, uuid: old.uuid });
    }
    if (!write && planned.some((item) => !previous[outputId(item)]))
        diagnostics.push(issue('Manifest is missing a generated output'));
    if (diagnostics.length || !moves.length) return diagnostics;
    const client = createClient(root);
    const result = await client.call('execute_javascript', {
        context: 'editor',
        args: { moves },
        code: `async function run(env) {
            for (const move of env.args.moves) {
                const id = (await Editor.Message.request('asset-db', 'query-asset-info', move.source))?.uuid;
                if (id !== move.uuid) throw Error('Unexpected asset identity at ' + move.source);
                if (move.target) {
                    await Editor.Message.request('asset-db', 'move-asset', move.source, move.target);
                    if ((await Editor.Message.request('asset-db','query-asset-info',move.target))?.uuid !== id) throw Error('Move failed ' + move.target);
                } else {
                    await Editor.Message.request('asset-db', 'delete-asset', move.source);
                    if ((await Editor.Message.request('asset-db','query-asset-info',move.source))?.uuid) throw Error('Delete failed ' + move.source);
                }
            } return true;
        }`,
    });
    if (result?.data?.ok === false) diagnostics.push(issue(result.data.error?.message ?? 'AssetDB operation failed'));
    return diagnostics;
}

export async function writeOutputManifest(root, config, planned) {
    if (!config.outputManifest) return;
    const path = resolve(root, config.outputManifest);
    const existing = await optional(path);
    const previous = existing ? JSON.parse(existing) : {};
    const outputs = {};
    for (const file of planned) {
        const { uuid } = JSON.parse(await readFile(assetPath(root, file.relPosix) + '.meta', 'utf8'));
        if (!uuid) throw Error('Missing AssetDB UUID for ' + file.relPosix);
        const id = outputId(file);
        if (previous[id] && previous[id].uuid !== uuid) throw Error('AssetDB identity changed: ' + file.relPosix);
        outputs[id] = { path: file.relPosix, uuid, sha256: digest(file.content) };
    }
    const text = JSON.stringify(outputs, null, 2) + '\n';
    if (existing?.replaceAll('\r\n', '\n') === text) return;
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temp, text, { flag: 'wx' });
        await rename(temp, path);
    } finally {
        await rm(temp, { force: true });
    }
}
