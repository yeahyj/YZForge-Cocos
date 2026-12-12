import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { frameworkLock, frameworkVersion, upgradeFramework } from '../tools/forge/framework-upgrade.mjs';

const script = 'assets/forge/core/value.ts';
const meta = script + '.meta';
const added = 'tools/forge/new/extra.mjs';
const manifest = 'forge.lock.json';
const read = (root: string, file: string) => fs.readFile(join(root, file), 'utf8');
async function put(root: string, file: string, text: string | Buffer) {
    const path = join(root, file);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, text);
}

async function setup(t: TestContext) {
    const temp = resolve(tmpdir());
    const base = await fs.mkdtemp(join(temp, 'forge-upgrade-'));
    assert.equal(dirname(base), temp);
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const root = join(base, 'framework');
    const target = join(base, 'game');
    for (const dir of [root, target]) {
        await put(dir, script, 'old\r\n');
        await put(dir, meta, 'stable-uuid');
        await put(dir, 'assets/forge.meta', 'root-uuid');
        await put(dir, 'extensions/forge-release/main.cjs', 'plugin');
        await put(dir, 'tools/forge/dev.mjs', 'cli');
    }
    const lock = await frameworkLock(target);
    lock.version = '2.0.0';
    const original = JSON.stringify(lock);
    await put(target, manifest, original);
    await put(root, script, 'new\n');
    await put(root, added, 'extra');
    return { root, target, base, lock, original };
}

test('hashes just managed framework files, normalizing text line endings and keeping binary bytes', async (t) => {
    const { root } = await setup(t);
    for (const path of [
        'assets/code/main.ts',
        'assets/boot/Project.ts',
        'assets/res/item.json',
        'tools/forge/samples/demo.ts',
        'docs/notes.md',
    ]) {
        await put(root, path, 'ignored');
    }
    const bytes = Buffer.from([2, 13, 10, 1]);
    await put(root, 'assets/forge/bytes.bin', bytes);
    const lock = await frameworkLock(root);
    assert.equal(lock.version, '3.0.0');
    assert.deepEqual(
        Object.keys(lock.files),
        [
            script,
            meta,
            'assets/forge.meta',
            'assets/forge/bytes.bin',
            'extensions/forge-release/main.cjs',
            'tools/forge/dev.mjs',
            added,
        ].sort(),
    );
    assert.equal(lock.files[script], createHash('sha256').update('new\n').digest('hex'));
    assert.equal(lock.files['assets/forge/bytes.bin'], createHash('sha256').update(bytes).digest('hex'));
    await put(root, script, 'new\r\n');
    assert.deepEqual(await frameworkLock(root), lock);
});

test('rejects empty baselines, malformed versions and downgrades before writing files', async (t) => {
    const { root, target, lock } = await setup(t);
    for (const invalid of [
        { ...lock, files: {} },
        ...['3', '03.0.0', '3.a.1', '3.0.1', '3.1.0', '10.0.0'].map((version) => ({ ...lock, version })),
    ]) {
        const original = JSON.stringify(invalid);
        await put(target, manifest, original);
        const report = await upgradeFramework(root, target, true);
        assert.equal(report.ok, false);
        assert.equal(await read(target, manifest), original);
        assert.equal(await read(target, script), 'old\r\n');
        await assert.rejects(read(target, added), { code: 'ENOENT' });
    }
});

test('previews and applies changes, preserving local metadata and locking the installed files', async (t) => {
    const { root, target, original } = await setup(t);
    await put(root, meta, 'incoming-uuid');
    await put(target, script, 'old\n');
    await put(target, 'assets/code/main.ts', 'game');
    await put(root, 'assets/code/main.ts', 'sample');
    const preview = await upgradeFramework(root, target, false);
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(preview.command, 'upgrade');
    assert.equal((preview.summary as any).dryRun, true);
    assert.equal(await read(target, script), 'old\n');
    assert.equal(await read(target, manifest), original);
    await assert.rejects(read(target, added), { code: 'ENOENT' });
    const applied = await upgradeFramework(root, target, true);
    assert.deepEqual(applied.diagnostics, []);
    assert.equal((applied.summary as any).written, 2);
    assert.equal(await read(target, script), 'new\n');
    assert.equal(await read(target, added), 'extra');
    assert.equal(await read(target, meta), 'stable-uuid');
    assert.equal(await read(target, 'assets/code/main.ts'), 'game');
    const actual = JSON.parse(await read(target, manifest));
    assert.equal(actual.version, frameworkVersion);
    assert.deepEqual(actual, await frameworkLock(target));
    const repeated = await upgradeFramework(root, target, true);
    assert.equal(repeated.ok, true);
    assert.equal((repeated.summary as any).written, 0);
});

test('blocks all writes on local edits, deletions, additions or a removed source file', async (t) => {
    const { root, target, original } = await setup(t);
    await put(target, meta, 'local edit');
    await fs.unlink(join(target, 'tools/forge/dev.mjs'));
    await fs.unlink(join(root, 'extensions/forge-release/main.cjs'));
    await put(target, added, 'locally created');
    const result = await upgradeFramework(root, target, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map((d: { code: string }) => d.code).sort(), [
        'FORGE_UPGRADE_CONFLICT',
        'FORGE_UPGRADE_DELETED',
        'FORGE_UPGRADE_MIGRATION_REQUIRED',
        'FORGE_UPGRADE_MODIFIED',
    ]);
    assert.equal(await read(target, 'extensions/forge-release/main.cjs'), 'plugin');
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, script), 'old\r\n');
    assert.equal(await read(target, meta), 'local edit');
    assert.equal(await read(target, added), 'locally created');
});

test('rejects missing manifests, malformed hashes, business files and traversal before accessing managed files', async (t) => {
    const { root, target, lock } = await setup(t);
    await fs.unlink(join(target, manifest));
    assert.equal((await upgradeFramework(root, target, true)).ok, false);
    for (const file of [
        'assets/forge/../../notes',
        'assets/forge/..\\..\\notes',
        'assets/forge/x:y',
        'tools/forge/samples/demo.ts',
        'assets/code/main.ts',
        '/assets/forge/file',
    ]) {
        await put(target, manifest, JSON.stringify({ ...lock, files: { [file]: lock.files[script] } }));
        const report = await upgradeFramework(root, target, true);
        assert.equal(report.ok, false);
        assert.match(report.diagnostics[0].message, /Invalid framework path/);
    }
    await put(target, manifest, JSON.stringify({ ...lock, files: { [script]: 'abc' } }));
    assert.equal((await upgradeFramework(root, target, true)).ok, false);
    assert.equal(await read(target, script), 'old\r\n');
});

test('rejects junctions in both file trees and at the destination root', async (t) => {
    const { root, target, base } = await setup(t);
    const alias = join(base, 'alias');
    const external = join(base, 'external');
    await fs.mkdir(external);
    await fs.symlink(target, alias, 'junction');
    assert.equal((await upgradeFramework(root, alias, true)).ok, false);
    const indirect = await upgradeFramework(root, join(alias, 'assets'), true);
    assert.match(indirect.diagnostics[0].message, /symbolic link/);
    await fs.symlink(external, join(target, 'tools/forge/new'), 'junction');
    assert.equal((await upgradeFramework(root, target, true)).ok, false);
    await fs.symlink(external, join(root, 'assets/forge/alias'), 'junction');
    await assert.rejects(frameworkLock(root), /symbolic link/);
    assert.equal(await read(target, script), 'old\r\n');
    assert.deepEqual(await fs.readdir(external), []);
});

test('rolls back changed files and new directories if the lock cannot be committed', async (t) => {
    const { root, target, original } = await setup(t);
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (source: string, destination: string) => {
        if (destination === join(target, manifest)) throw Error('lock write failed');
        return rename(source, destination);
    });
    const failed = await upgradeFramework(root, target, true);
    assert.equal(failed.ok, false);
    assert.match(failed.diagnostics[0].message, /lock write failed/);
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, script), 'old\r\n');
    assert.deepEqual(await fs.readdir(join(target, 'tools/forge')), ['dev.mjs']);
    assert.deepEqual(
        (await fs.readdir(target)).filter((name) => name.startsWith('.forge-')),
        [],
    );
});
