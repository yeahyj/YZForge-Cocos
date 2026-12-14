import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createGeneratedAssets } from './generated-assets.mjs';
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

function manifestText(outputs) {
    return JSON.stringify(outputs, null, 2) + '\n';
}

// Identity checks run before any AssetDB request, including during a dry run.
async function inspectManifest(root, config, planned, check, plan) {
    if (!config.outputManifest) return;
    const { diagnostics, moves } = plan;
    for (const file of planned) assetPath(root, file.relPosix);
    const manifestPath = resolve(root, config.outputManifest);
    const raw = await optional(manifestPath);
    const issue = (message) => createDiagnostic('FORGE_LUBAN_OUTPUT_MANIFEST', message, { root, file: manifestPath });
    if (raw === null && check) {
        diagnostics.push(issue('Generate the Luban output manifest'));
        return;
    }
    let previous;
    try {
        previous = raw === null ? {} : JSON.parse(raw);
        if (!previous || Array.isArray(previous) || typeof previous !== 'object') throw Error('Expected an object');
    } catch (error) {
        diagnostics.push(issue('Cannot read managed output manifest: ' + error.message));
        return;
    }
    const targets = new Map(planned.map((file) => [outputId(file), file]));
    if (targets.size !== planned.length) {
        diagnostics.push(issue('Duplicate Luban output name'));
        return;
    }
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
            if (check && digest(next.content) !== old.sha256)
                diagnostics.push(issue('Regenerate manifest for ' + old.path));
            continue;
        }
        if (check) {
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
        moves.push({ from: old.path, path: next?.relPosix, uuid: old.uuid, existing });
    }

    if (check && planned.some((item) => !previous[outputId(item)]))
        diagnostics.push(issue('Manifest is missing a generated output'));
    // An unknown UUID means a new manifest entry. Its actual value is read after import.
    const expected = {};
    for (const [id, item] of targets) {
        expected[id] = { path: item.relPosix, uuid: previous[id]?.uuid, sha256: digest(item.content) };
    }
    if (raw?.replaceAll('\r\n', '\n') !== manifestText(expected)) {
        plan.manifest = { path: config.outputManifest, action: raw === null ? 'create' : 'update' };
    }
}

function assetChanges(changes, action, path, from) {
    for (const suffix of ['', '.meta']) {
        changes.push({ action, path: path + suffix, ...(from && { from: from + suffix }) });
    }
}

/** Plan against the post-move layout. Preview and publication share these exact in-memory writes. */
export async function planLubanOutputs(root, config, planned, check = false) {
    const diagnostics = [],
        moves = [],
        changes = [],
        writes = [];
    const plan = { diagnostics, moves, changes, writes, planned, manifest: undefined };
    await inspectManifest(root, config, planned, check, plan);
    if (diagnostics.length) return plan;
    const relocated = new Map();
    for (const move of moves) {
        if (move.path) {
            relocated.set(move.path, move.existing);
            assetChanges(changes, 'move', move.path, move.from);
        } else assetChanges(changes, 'delete', move.from);
    }
    for (const item of planned) {
        const path = item.relPosix;
        const existing = relocated.get(path) ?? (await optional(item.absPath));
        if (existing?.replaceAll('\r\n', '\n') === item.content) continue;
        if (check) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_LUBAN_STALE',
                    `Luban output "${path}" is missing or out of date with "${config.conf}"`,
                    {
                        root,
                        file: item.absPath,
                        hint: 'Run "npm run generate" (or "npm run forge -- config") to regenerate Luban outputs.',
                    },
                ),
            );
            continue;
        }
        const restoreSource = existing === null && (await optional(item.absPath + '.meta')) !== null;
        const isNew = existing === null && !restoreSource;
        if (isNew) assetChanges(changes, 'create', path);
        else changes.push({ action: restoreSource ? 'restore' : 'update', path });
        writes.push({ ...item, isNew, restoreSource, existing });
    }
    if (plan.manifest) changes.push(plan.manifest);
    return plan;
}

async function relocate(client, operations) {
    const moves = operations.map(({ from, path, uuid }) => ({
        source: 'db://' + from,
        target: path ? 'db://' + path : null,
        uuid,
    }));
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

    if (result?.data?.ok === false) throw Error(result.data.error?.message ?? 'AssetDB operation failed');
}

export async function applyLubanOutputs(root, config, plan, editor) {
    if (plan.diagnostics.length) throw Error('Resolve Luban output conflicts before publishing');
    if (plan.moves.length) {
        for (const { from, path, existing } of plan.moves) {
            if ((await optional(resolve(root, from))) !== existing)
                throw Error('Output changed before AssetDB operation: ' + from);
            if (
                path &&
                ((await optional(resolve(root, path))) !== null ||
                    (await optional(resolve(root, path + '.meta'))) !== null)
            )
                throw Error('Move destination appeared: ' + path);
        }
        await relocate(editor ?? createClient(root), plan.moves);
    }
    await createGeneratedAssets(
        root,
        plan.writes.filter((item) => item.isNew),
    );
    for (const item of plan.writes) {
        if (item.isNew) continue;
        if ((await optional(item.absPath)) !== item.existing)
            throw Error('Output changed during export: ' + item.relPosix);
        await writeFile(item.absPath, item.content, { encoding: 'utf8', flag: item.restoreSource ? 'wx' : 'w' });
    }
    if (plan.manifest) await writeOutputManifest(root, config, plan.planned);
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
    const text = manifestText(outputs);
    if (existing?.replaceAll('\r\n', '\n') === text) return;
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temp, text, { flag: 'wx' });
        await rename(temp, path);
    } finally {
        await rm(temp, { force: true });
    }
}
