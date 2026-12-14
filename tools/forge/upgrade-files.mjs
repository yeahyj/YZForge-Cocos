import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { relative, resolve } from 'node:path';

export const lockPath = 'forge.lock.json';
export const directories = ['assets/forge', 'tools/forge', 'extensions/forge-release'];

export function assertManaged(file) {
    const parts = file.split('/');
    if (
        (file !== 'assets/forge.meta' && !directories.some((dir) => file.startsWith(dir + '/'))) ||
        parts.some((part) => !part || /[\\:\0]|[. ]$/.test(part) || part.toLowerCase() === 'samples')
    ) {
        throw Error('Invalid framework path: ' + file);
    }
}

export function sha256(file, bytes) {
    // Git can materialize the same text with LF or CRLF. Keep binary assets byte-exact.
    const data =
        /\.(?:[cm]?[jt]s|json|meta|md|css|html|txt)$/i.test(file) &&
        bytes.includes(13) &&
        !bytes.includes(0) &&
        isUtf8(bytes)
            ? bytes.toString('utf8').replaceAll('\r\n', '\n')
            : bytes;
    return createHash('sha256').update(data).digest('hex');
}

export async function inspect(path) {
    const stat = await fs.lstat(path, { bigint: true }).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (stat && !stat.isDirectory() && !stat.isFile()) throw Error('Unsafe file or symbolic link: ' + path);
    return stat;
}

export async function checkRoot(root) {
    if (!(await inspect(root))?.isDirectory()) throw Error('Expected a project directory: ' + root);
    if (relative(root, await fs.realpath(root))) throw Error('Project path contains a symbolic link: ' + root);
}

// Check every existing parent with lstat, including dangling junctions. Only the write phase creates directories.
export async function locate(root, file, onCreate) {
    const parts = file.split('/');
    let parent = root;
    for (const name of parts.slice(0, -1)) {
        parent = resolve(parent, name);
        const entry = await inspect(parent);
        if (!entry) {
            if (!onCreate) return;
            await fs.mkdir(parent);
            await onCreate(relative(root, parent).replaceAll('\\', '/'), parent);
        } else if (!entry.isDirectory()) {
            throw Error('Expected a directory: ' + parent);
        }
    }
    return inspect(resolve(root, file));
}

export async function readOptional(root, file, onCreate) {
    const entry = await locate(root, file, onCreate);
    if (!entry) return;
    if (!entry.isFile()) throw Error('Expected a framework file: ' + file);
    return fs.readFile(resolve(root, file));
}

const guardName = '.forge-upgrade.lock';
const digest = (data) => createHash('sha256').update(data).digest('hex');
const active = new Set();

// Keep the actual file linked until commit. A digest alone cannot distinguish another writer's identical bytes.
const payload = (stage, file) => resolve(stage, 'file-' + digest(file));
const directoryRecord = (folder) => 'dir-' + digest(folder);
function identity(entry) {
    if (!entry?.ino) throw Error('Cannot establish filesystem identity');
    return [entry.dev, entry.ino, entry.birthtimeNs].join(':');
}

async function durable(path, bytes) {
    const handle = await fs.open(path, 'wx');
    try {
        await handle.writeFile(bytes);
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function removeFile(path) {
    await fs.unlink(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
}

function validateChange(change) {
    const { file, before, after } = change;
    if (
        typeof file !== 'string' ||
        typeof after !== 'string' ||
        !/^[a-f0-9]{64}$/.test(after) ||
        (before !== null &&
            (typeof before !== 'string' ||
                Buffer.from(before, 'base64').toString('base64') !== before ||
                file.toLowerCase().endsWith('.meta')))
    )
        throw Error('Invalid upgrade journal entry: ' + file);
    if ([lockPath, 'tsconfig.json', 'import-map.json'].includes(file)) {
        if (before === null) throw Error('Missing original configuration in upgrade journal: ' + file);
    } else assertManaged(file);
}

async function prepare(root, writes) {
    const changes = [];
    const missing = new Set();
    for (const { file, before, after } of writes) {
        const change = { file, before: before?.toString('base64') ?? null, after: digest(after) };
        validateChange(change);
        const current = await readOptional(root, file);
        if (!matchesBefore(change, current)) throw Error('File changed during upgrade: ' + file);
        if (!before) {
            const path = file.split('/');
            for (let i = 1; i < path.length; i++) {
                const folder = path.slice(0, i).join('/');
                if (!(await inspect(resolve(root, folder)))) missing.add(folder);
            }
        }
        changes.push(change);
    }
    return {
        schema: 2,
        root: resolve(root),
        rootId: identity(await inspect(root)),
        pid: process.pid,
        token: randomUUID(),
        changes,
        missing: [...missing],
    };
}

function parse(root, rootId, bytes) {
    const { journal, checksum } = JSON.parse(bytes.toString('utf8'));
    if (
        !journal ||
        checksum !== digest(JSON.stringify(journal)) ||
        journal.schema !== 2 ||
        typeof journal.root !== 'string' ||
        relative(root, journal.root) !== '' ||
        journal.rootId !== rootId ||
        !Number.isSafeInteger(journal.pid) ||
        journal.pid <= 0 ||
        typeof journal.token !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(journal.token) ||
        !Array.isArray(journal.changes) ||
        !journal.changes.length ||
        !Array.isArray(journal.missing)
    )
        throw Error('Invalid or incomplete upgrade journal');
    for (const change of journal.changes) validateChange(change);
    for (const folder of journal.missing) {
        if (
            typeof folder !== 'string' ||
            !journal.changes.some(({ file, before }) => before === null && file.startsWith(folder + '/'))
        )
            throw Error('Invalid journal directory');
    }
    return { ...journal, root };
}
function matchesBefore({ before }, current) {
    return before === null ? !current : current?.equals(Buffer.from(before, 'base64'));
}

const stageOf = (journal) => resolve(journal.root, '.forge-upgrade-' + journal.token);

function ensureInactive(pid, rootId) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid upgrade owner');
    if (pid === process.pid && !active.has(rootId)) return;
    try {
        process.kill(pid, 0);
    } catch (error) {
        if (error.code === 'ESRCH') return;
        throw error;
    }
    throw Error('Upgrade already in progress (PID ' + pid + ')');
}

// Publish a complete file in a single operation. The hard link fails if a new path already exists.
async function install(root, stage, file, bytes, before, restoring = false) {
    const next = resolve(stage, 'next');
    const source = restoring ? next : payload(stage, file);
    await durable(source, bytes);
    if (!restoring && before) await fs.link(source, next);
    const path = resolve(root, file);
    const record = async (folder, path) => {
        await durable(resolve(stage, directoryRecord(folder)), identity(await inspect(path)));
    };
    const current = await readOptional(root, file, before ? undefined : record);
    if (before ? !current?.equals(before) : current) throw Error('File changed during upgrade: ' + file);
    if (restoring) await assertPublished(root, stage, file);
    if (before) await fs.rename(next, path);
    else await fs.link(source, path);
}

async function assertPublished(root, stage, file) {
    const proof = await inspect(payload(stage, file));
    const installed = await locate(root, file);
    if (!proof?.isFile() || !installed?.isFile() || identity(proof) !== identity(installed))
        throw Error('Cannot confirm upgrade ownership during rollback: ' + file);
}

async function rollbackInput(journal, change, planning) {
    const current = await readOptional(journal.root, change.file);
    if (planning && matchesBefore(change, current)) return;
    if (!current || digest(current) !== change.after) throw Error('File changed during rollback: ' + change.file);
    await assertPublished(journal.root, stageOf(journal), change.file);
    return current;
}

async function rollbackPlan(journal) {
    const result = [];
    for (const change of journal.changes.toReversed()) {
        if (await rollbackInput(journal, change, true)) result.push(change);
    }
    return result;
}

async function rollback(journal, changes) {
    const { root } = journal,
        stage = stageOf(journal);
    await removeFile(resolve(stage, 'next'));
    for (const change of changes) {
        const current = await rollbackInput(journal, change, false);
        if (change.before === null) await fs.unlink(resolve(root, change.file));
        else await install(root, stage, change.file, Buffer.from(change.before, 'base64'), current, true);
    }
    for (const dir of journal.missing.toReversed()) {
        const info = await locate(root, dir);
        const created = await readOptional(stage, directoryRecord(dir));
        if (info?.isDirectory() && created?.toString() === identity(info))
            await fs.rmdir(resolve(root, dir)).catch((error) => {
                if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
            });
    }
    if ((await rollbackPlan(journal)).length) throw Error('Restored files failed verification');
}

async function cleanup(stage, warn) {
    try {
        if (!(await inspect(stage))?.isDirectory()) throw Error('Missing upgrade backup directory');
        for (const name of await fs.readdir(stage)) {
            if (/^(?:next|backup|claim-\d+|owner-[a-f0-9-]{36}|(?:file|dir)-[a-f0-9]{64})$/.test(name))
                await removeFile(resolve(stage, name));
        }
        await fs.rmdir(stage);
    } catch (error) {
        // Removal of the guard committed the install or rollback. Do not tell callers to retry it.
        warn(stage, error);
    }
}

export async function interrupted(root) {
    return !!(await inspect(resolve(root, guardName)));
}

// Each retry has its own exclusive claim. A second interruption leaves an auditable PID chain.
export async function recoverUpgrade(root, write, warn) {
    const guard = resolve(root, guardName);
    const bytes = await readOptional(root, guardName);
    if (!bytes) throw Error('No interrupted upgrade to recover');
    const rootId = identity(await inspect(root));
    const journal = parse(root, rootId, bytes);
    const stage = stageOf(journal);
    if (!(await inspect(stage))?.isDirectory()) throw Error('Missing upgrade backup directory');
    ensureInactive(journal.pid, rootId);
    let index = 0;
    for (; ; index++) {
        const claim = await readOptional(stage, 'claim-' + index);
        if (!claim) break;
        ensureInactive(Number(claim.toString()), rootId);
    }
    const plan = await rollbackPlan(journal);
    const result = {
        files: plan.map(({ file, before }) => ({ path: file, action: before === null ? 'remove' : 'restore' })),
        written: 0,
    };
    if (!write) return result;
    if (active.has(rootId)) throw Error('Upgrade already in progress');
    active.add(rootId);
    try {
        const tmp = resolve(stage, 'owner-' + randomUUID());
        await durable(tmp, String(process.pid));
        await fs.link(tmp, resolve(stage, 'claim-' + index));
        if (!(await readOptional(root, guardName))?.equals(bytes))
            throw Error('Upgrade journal changed during recovery');
        await rollback(journal, plan);
        await fs.unlink(guard);
        await cleanup(stage, warn);
        return { ...result, written: plan.length, verified: true };
    } finally {
        active.delete(rootId);
    }
}

export async function applyUpgrade(root, writes, verify, warn) {
    const rootId = identity(await inspect(root));
    if (active.has(rootId)) throw Error('Upgrade already in progress');
    active.add(rootId);
    const guard = resolve(root, guardName);
    let stage,
        published = false;
    try {
        const journal = await prepare(root, writes);
        await fs.mkdir(stageOf(journal));
        stage = stageOf(journal);
        const path = resolve(stage, 'backup');
        await durable(path, JSON.stringify({ journal, checksum: digest(JSON.stringify(journal)) }));
        // No project files are touched until the complete recovery record is visible.
        await fs.link(path, guard);
        published = true;
        const installed = [];
        try {
            for (const [i, { file, before, after }] of writes.entries()) {
                await install(root, stage, file, after, before);
                installed.push(journal.changes[i]);
            }
            await verify();
        } catch (error) {
            try {
                const partial = { ...journal, changes: installed };
                await rollback(partial, await rollbackPlan(partial));
            } catch (cause) {
                throw Error(
                    error.message +
                        '. Incomplete rollback: ' +
                        cause.message +
                        '. Keep ' +
                        guardName +
                        ' for recovery.',
                    { cause },
                );
            }
            await fs.unlink(guard);
            published = false;
            throw error;
        }
        await fs.unlink(guard);
        published = false;
    } finally {
        active.delete(rootId);
        if (stage && !published) await cleanup(stage, warn);
    }
}
