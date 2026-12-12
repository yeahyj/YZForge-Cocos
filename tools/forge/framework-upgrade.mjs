import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { createCliReport, createDiagnostic } from './diagnostics.mjs';

export const frameworkVersion = '3.0.0';
const lockPath = 'forge.lock.json';
const directories = ['assets/forge', 'tools/forge', 'extensions/forge-release'];

function assertManaged(file) {
    const parts = file.split('/');
    if (
        (file !== 'assets/forge.meta' && !directories.some((dir) => file.startsWith(dir + '/'))) ||
        parts.some((part) => !part || /[\\:\0]|[. ]$/.test(part) || part.toLowerCase() === 'samples')
    ) {
        throw Error('Invalid framework path: ' + file);
    }
}

function sha256(file, bytes) {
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

async function inspect(path) {
    const stat = await fs.lstat(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (stat && !stat.isDirectory() && !stat.isFile()) throw Error('Unsafe file or symbolic link: ' + path);
    return stat;
}

async function checkRoot(root) {
    if (!(await inspect(root))?.isDirectory()) throw Error('Expected a project directory: ' + root);
    if (relative(root, await fs.realpath(root))) throw Error('Project path contains a symbolic link: ' + root);
}

// Check every existing parent with lstat, including dangling junctions. Only the write phase creates directories.
async function locate(root, file, created) {
    const parts = file.split('/');
    let parent = root;
    for (const name of parts.slice(0, -1)) {
        parent = resolve(parent, name);
        const entry = await inspect(parent);
        if (!entry) {
            if (!created) return;
            await fs.mkdir(parent);
            created.push(parent);
        } else if (!entry.isDirectory()) {
            throw Error('Expected a directory: ' + parent);
        }
    }
    return inspect(resolve(root, file));
}

async function readOptional(root, file, created = undefined) {
    const entry = await locate(root, file, created);
    if (!entry) return;
    if (!entry.isFile()) throw Error('Expected a framework file: ' + file);
    return fs.readFile(resolve(root, file));
}

async function snapshot(root) {
    await checkRoot(root);
    const paths = [];
    async function collect(dir) {
        for (const name of await fs.readdir(resolve(root, dir))) {
            if (name.toLowerCase() === 'samples') continue;
            const file = dir + '/' + name;
            assertManaged(file);
            const entry = await inspect(resolve(root, file));
            if (entry?.isDirectory()) await collect(file);
            else paths.push(file);
        }
    }
    for (const dir of directories) {
        const entry = await locate(root, dir);
        if (!entry) continue;
        if (!entry.isDirectory()) throw Error('Expected a framework directory: ' + dir);
        await collect(dir);
    }
    if (await locate(root, 'assets/forge.meta')) paths.push('assets/forge.meta');
    if (!paths.length) throw Error('No framework files found in ' + root);
    /** @type {Record<string, string>} */
    const files = {};
    const contents = new Map();
    for (const file of paths.sort()) {
        const bytes = await fs.readFile(resolve(root, file));
        contents.set(file, bytes);
        files[file] = sha256(file, bytes);
    }
    return { lock: { version: frameworkVersion, files }, contents };
}

/** Compute the deterministic framework baseline used by new projects. */
export async function frameworkLock(root) {
    return (await snapshot(root)).lock;
}

function parseLock(bytes) {
    if (!bytes) throw Error('Missing ' + lockPath);
    const old = JSON.parse(bytes.toString('utf8'));
    if (
        typeof old?.version !== 'string' ||
        !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(old.version) ||
        !old.files ||
        typeof old.files !== 'object' ||
        Array.isArray(old.files) ||
        !Object.keys(old.files).length
    ) {
        throw Error('Invalid ' + lockPath);
    }
    const current = frameworkVersion.split('.').map(Number);
    const previous = old.version.split('.').map(Number);
    for (let i = 0; i < current.length; i++) {
        if (previous[i] > current[i])
            throw Error('Cannot downgrade framework from ' + old.version + ' to ' + frameworkVersion);
        if (previous[i] < current[i]) break;
    }
    for (const [file, hash] of Object.entries(old.files)) {
        assertManaged(file);
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid framework hash: ' + file);
    }
    return old;
}

async function apply(target, writes) {
    const guard = resolve(target, '.forge-upgrade.lock');
    const handle = await fs.open(guard, 'wx');
    const created = [];
    const installed = [];
    let stage;
    try {
        stage = await fs.mkdtemp(resolve(target, '.forge-upgrade-'));
        for (const [index, change] of writes.entries()) {
            const { file, before, after } = change;
            const tmp = resolve(stage, String(index));
            await fs.writeFile(tmp, after, { flag: 'wx' });
            const current = await readOptional(target, file, created);
            const path = resolve(target, file);
            if (before) {
                if (!current?.equals(before)) throw Error('File changed during upgrade: ' + file);
                await fs.rename(tmp, path);
            } else {
                await fs.copyFile(tmp, path, fs.constants.COPYFILE_EXCL);
            }
            installed.push(change);
        }
    } catch (failure) {
        const errors = [];
        for (const { file, before, after } of installed.reverse()) {
            try {
                const current = await readOptional(target, file);
                if (!current?.equals(after)) throw Error('File changed during rollback: ' + file, { cause: failure });
                const path = resolve(target, file);
                if (before) {
                    const tmp = resolve(stage, 'restore');
                    await fs.writeFile(tmp, before);
                    await fs.rename(tmp, path);
                } else await fs.unlink(path);
            } catch (error) {
                errors.push(error.message);
            }
        }
        for (const dir of created.reverse()) {
            try {
                await fs.rmdir(dir);
            } catch (error) {
                errors.push(error.message);
            }
        }
        if (errors.length)
            throw Error(failure.message + '. Incomplete rollback: ' + errors.join(', '), { cause: failure });
        throw failure;
    } finally {
        await handle.close();
        await fs.unlink(guard);
        if (stage) await fs.rm(stage, { recursive: true, force: true });
    }
}

/** Plan a conflict-free upgrade from the framework source to a previously locked project. */
export async function upgradeFramework(root, target, write = false) {
    const diagnostics = [];
    const summary = {
        fromVersion: '',
        toVersion: frameworkVersion,
        target,
        dryRun: !write,
        write,
        files: [],
        written: 0,
    };
    const report = () => createCliReport('upgrade', diagnostics, summary);
    try {
        await checkRoot(target);
        const original = await readOptional(target, lockPath);
        const old = parseLock(original);
        summary.fromVersion = old.version;
        const { lock, contents } = await snapshot(root);
        const writes = [];
        const paths = new Set([...Object.keys(old.files), ...contents.keys()]);
        for (const file of [...paths].sort()) {
            const before = await readOptional(target, file);
            const baseline = old.files[file];
            const current = before && sha256(file, before);
            const incoming = lock.files[file];
            if (baseline && baseline !== current) {
                diagnostics.push(
                    createDiagnostic(
                        before ? 'FORGE_UPGRADE_MODIFIED' : 'FORGE_UPGRADE_DELETED',
                        'Restore the locally changed framework file before upgrading.',
                        { file },
                    ),
                );
            } else if (!incoming) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_UPGRADE_MIGRATION_REQUIRED',
                        'The new framework removed this file. Migrate it manually.',
                        { file },
                    ),
                );
            } else if (!baseline && before && current !== incoming) {
                diagnostics.push(
                    createDiagnostic('FORGE_UPGRADE_CONFLICT', 'New framework file conflicts with a local file.', {
                        file,
                    }),
                );
            } else if (current === incoming) {
                if (!baseline) summary.files.push({ path: file, action: 'adopt' });
            } else if (before && file.toLowerCase().endsWith('.meta')) {
                // Preserve existing Creator UUIDs and pin the actual target bytes in the next lock.
                lock.files[file] = current;
                summary.files.push({ path: file, action: 'preserve' });
            } else {
                writes.push({ file, before, after: contents.get(file) });
                summary.files.push({ path: file, action: before ? 'update' : 'create' });
            }
        }
        if (!write || diagnostics.length) return report();
        if (old.version !== lock.version || [...paths].some((path) => old.files[path] !== lock.files[path])) {
            const after = Buffer.from(JSON.stringify(lock, null, 2) + '\n');
            writes.push({ file: lockPath, before: original, after });
        }
        if (writes.length) await apply(target, writes);
        summary.written = writes.filter(({ file }) => file !== lockPath).length;
    } catch (error) {
        diagnostics.push(createDiagnostic('FORGE_UPGRADE_FAILED', error.message));
    }
    return report();
}
