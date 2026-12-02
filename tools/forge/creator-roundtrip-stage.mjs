import { randomUUID } from 'node:crypto';
import { readdir, open, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';

// Creator's prefab editing mode is shared by all clients of one editor.
export async function withCreatorRoundtripStage(root, request, run) {
    const lockPath = join(root, 'temp', 'forge-creator-roundtrip.lock');
    const lock = await open(lockPath, 'wx');
    try {
        const scene = (message, ...args) => request('scene', message, ...args);
        const db = (message, ...args) => request('asset-db', message, ...args);
        const initialScene = await scene('query-current-scene');
        if (!initialScene || (await scene('query-dirty')))
            throw new Error('A saved, clean scene is required in the isolated project');
        const name = '__forge_roundtrip_' + randomUUID();
        const dir = 'db://assets/res/' + name;
        if (await db('query-asset-info', dir)) throw new Error('Roundtrip stage already exists: ' + dir);
        const folder = await db('create-asset', dir, null, { overwrite: false });
        if (!folder?.uuid) throw new Error('Creator did not create the roundtrip folder');
        const owned = new Map();
        const remember = (info) => owned.set(dir + '/' + basename(info.file), info.uuid);
        try {
            return await run(dir, remember);
        } finally {
            try {
                if ((await scene('query-current-scene')) !== initialScene) await scene('open-scene', initialScene);
            } finally {
                if ((await db('query-asset-info', dir))?.uuid === folder.uuid) {
                    for (const [url, uuid] of [...owned].reverse()) {
                        if ((await db('query-asset-info', url))?.uuid === uuid) await db('delete-asset', uuid);
                    }
                    // Unimported files and assets added by someone else also protect the directory.
                    if ((await readdir(join(root, 'assets', 'res', name))).length === 0)
                        await db('delete-asset', folder.uuid);
                }
            }
        }
    } finally {
        try {
            await lock.close();
        } finally {
            await unlink(lockPath);
        }
    }
}
