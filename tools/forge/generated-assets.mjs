import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createClient } from './mcp.mjs';

async function createExclusive(path, content) {
    try {
        await writeFile(path, content, { flag: 'wx' });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
}

function newMeta(path, kind) {
    const hex = createHash('sha256').update(path).digest('hex');
    const uuid = [
        hex.slice(0, 8),
        hex.slice(8, 12),
        '4' + hex.slice(13, 16),
        'a' + hex.slice(17, 20),
        hex.slice(20, 32),
    ].join('-');
    return {
        ver: kind === 'typescript' ? '4.0.24' : '2.0.1',
        importer: kind,
        imported: true,
        uuid,
        files: kind === 'typescript' ? [] : ['.json'],
        subMetas: {},
        userData: {},
    };
}

/** @param {string} root @param {{relPosix:string, content:string, kind:string}[]} files @param {(root:string) => Pick<ReturnType<typeof createClient>, 'call'>} connect */
export async function createGeneratedAssets(root, files, connect = createClient) {
    if (!files.length) return;
    let client;
    try {
        client = connect(root);
        await client.call('get_project_info');
    } catch (error) {
        const refused = (cause) =>
            cause instanceof AggregateError
                ? cause.errors.length > 0 && cause.errors.every(refused)
                : cause?.code === 'ECONNREFUSED';
        const missingConfig = !client && !(error instanceof AggregateError) && error.code === 'ENOENT';
        if (!missingConfig && !refused(error instanceof AggregateError ? error : (error.cause ?? error))) throw error;
        for (const file of files) {
            const path = resolve(root, file.relPosix);
            await mkdir(dirname(path), { recursive: true });
            await createExclusive(path, file.content);
            if ((await readFile(path, 'utf8')).replaceAll('\r\n', '\n') !== file.content)
                throw Error('Conflicting generated asset ' + file.relPosix, { cause: error });
            await createExclusive(path + '.meta', JSON.stringify(newMeta(file.relPosix, file.kind), null, 2) + '\n');
        }
        return;
    }
    // Once a live editor accepts the batch, it owns identity, even on a partial response.
    for (let i = 0; i < files.length; i += 12) {
        const response = await client.call('execute_javascript', {
            context: 'editor',
            code: `async function run(env) { for (const f of env.args.files) {
                const item = await Editor.Message.request('asset-db', 'create-asset', f.url, f.source, {overwrite:false,rename:false});
                if (!item?.uuid || item.url !== f.url) throw Error('AssetDB did not create ' + f.url);
            } return true; }`,
            args: { files: files.slice(i, i + 12).map((f) => ({ url: 'db://' + f.relPosix, source: f.content })) },
        });
        if (response?.data?.ok === false) throw Error(response.data.error?.message ?? 'AssetDB batch creation failed');
    }
}
