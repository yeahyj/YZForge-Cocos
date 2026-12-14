import fs from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCliReport, createDiagnostic } from './diagnostics.mjs';
import {
    applyUpgrade,
    assertManaged,
    checkRoot,
    directories,
    inspect,
    interrupted,
    locate,
    lockPath,
    readOptional,
    recoverUpgrade,
    sha256,
} from './upgrade-files.mjs';
import { planAliases, projectAdvice } from './upgrade-config.mjs';
import { apiChanges } from './upgrade-api.mjs';

export const frameworkVersion = '3.2.0';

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

async function verifyInstall(target, lock, baseline, aliases) {
    const { expected } = aliases;
    const installed = await readOptional(target, lockPath);
    if (!installed?.equals(baseline)) throw Error('Integrity check failed: ' + lockPath);
    const entries = Object.entries(lock.files);
    for (const [file, hash] of entries) {
        const bytes = await readOptional(target, file);
        if (!bytes || sha256(file, bytes) !== hash) throw Error('Integrity check failed: ' + file);
    }
    for (const [file, bytes] of expected) {
        if (!(await readOptional(target, file))?.equals(bytes))
            throw Error('Configuration changed during upgrade: ' + file);
    }
    aliases.verify?.();
    return { managedFiles: entries.length, projectFiles: [...expected.keys()], lock: lockPath };
}

/** Plan a conflict-free upgrade from the framework source to a previously locked project. */
export async function upgradeFramework(root, target, write = false, { recover = false } = {}) {
    const diagnostics = [];
    const summary = {
        fromVersion: '',
        toVersion: frameworkVersion,
        target,
        dryRun: !write,
        write,
        recover,
        files: [],
        migrations: [],
        advice: [],
        api: { added: [], removed: [], changed: [] },
        written: 0,
    };
    const report = () => createCliReport('upgrade', diagnostics, summary);
    const cleanupWarning = (stage, error) => {
        summary.cleanupDirectory = stage;
        diagnostics.push(
            createDiagnostic('FORGE_UPGRADE_CLEANUP_WARNING', 'Cannot clean up the upgrade backup: ' + error.message, {
                file: stage,
                severity: 'warning',
                hint: 'Inspect the remaining backup directory and remove it manually when safe.',
            }),
        );
    };
    try {
        await checkRoot(target);
        if (recover) {
            Object.assign(summary, await recoverUpgrade(target, write, cleanupWarning));
            return report();
        }
        if (await interrupted(target)) {
            diagnostics.push(
                createDiagnostic('FORGE_UPGRADE_RECOVERY_REQUIRED', 'Another upgrade is active or was interrupted.', {
                    file: '.forge-upgrade.lock',
                    hint: 'Wait for the other process to finish or inspect the rollback with upgrade <project> --recover.',
                }),
            );
            return report();
        }
        const original = await readOptional(target, lockPath);
        const old = parseLock(original);
        summary.fromVersion = old.version;
        const { lock, contents } = await snapshot(root);
        const writes = [];
        const previous = new Map();
        const paths = new Set([...Object.keys(old.files), ...contents.keys()]);
        for (const file of [...paths].sort()) {
            const before = await readOptional(target, file);
            if (before) previous.set(file, before);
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
        const aliases = await planAliases(root, target, contents, writes, summary, diagnostics);
        summary.advice = await projectAdvice(root, target);
        if (
            writes.some(({ file }) => file.endsWith('.ts')) ||
            summary.migrations.length ||
            summary.files.some(({ action }) => action === 'adopt')
        )
            summary.api = apiChanges(previous, contents, aliases);
        if (!write || diagnostics.length) return report();
        let baseline = original;
        if (old.version !== lock.version || [...paths].some((path) => old.files[path] !== lock.files[path])) {
            baseline = Buffer.from(JSON.stringify(lock, null, 2) + '\n');
            writes.push({ file: lockPath, before: original, after: baseline });
        }
        const verify = async () => {
            summary.integrity = await verifyInstall(target, lock, baseline, aliases);
        };
        if (writes.length) await applyUpgrade(target, writes, verify, cleanupWarning);
        else await verify();
        summary.written = writes.filter(({ file }) => file !== lockPath).length;
    } catch (error) {
        diagnostics.unshift(createDiagnostic('FORGE_UPGRADE_FAILED', error.message));
    }
    return report();
}
