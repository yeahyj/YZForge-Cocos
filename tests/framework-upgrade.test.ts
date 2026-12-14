import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { frameworkLock, frameworkVersion, upgradeFramework } from '../tools/forge/framework-upgrade.mjs';
import { apiChanges } from '../tools/forge/upgrade-api.mjs';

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
    assert.equal(lock.version, frameworkVersion);
    const coreFiles = [script, meta, 'assets/forge.meta', 'assets/forge/bytes.bin'];
    const tools = ['extensions/forge-release/main.cjs', 'tools/forge/dev.mjs', added];
    assert.deepEqual(Object.keys(lock.files), [...coreFiles, ...tools].sort());
    assert.equal(lock.files[script], createHash('sha256').update('new\n').digest('hex'));
    assert.equal(lock.files['assets/forge/bytes.bin'], createHash('sha256').update(bytes).digest('hex'));
    await put(root, script, 'new\r\n');
    assert.deepEqual(await frameworkLock(root), lock);
});

test('rejects empty baselines, malformed versions and downgrades before writing files', async (t) => {
    const { root, target, lock } = await setup(t);
    const [major, minor, patch] = frameworkVersion.split('.').map(Number);
    const future = [
        [major, minor, patch + 1],
        [major, minor + 1, 0],
        [major + 1, 0, 0],
    ].map((v) => v.join('.'));
    for (const invalid of [
        { ...lock, files: {} },
        ...['3', '03.0.0', '3.a.1', ...future].map((version) => ({ ...lock, version })),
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

const alias = '@forge/kits/game';
const oldAlias = '@forge/core';
const entry = 'assets/forge/kits/game/index.ts';
const mapFile = 'import-map.json';
const tsFile = 'tsconfig.json';
async function upgradeCase(t: TestContext) {
    const fixture = await setup(t);
    const { target, root } = fixture;
    await put(root, entry, "export { Score as GameScore } from '../../core/value';");
    await put(
        root,
        script,
        'export interface Score { value: string }\nexport function play(seed: number){return seed;}\nexport const added=10;',
    );
    await put(
        target,
        script,
        'export interface Score { value: number }\nexport function play(seed: number){return seed+1;}\nexport const removed=10;',
    );
    const old = await frameworkLock(target);
    old.version = fixture.lock.version;
    await put(target, manifest, JSON.stringify(old));
    await put(
        root,
        mapFile,
        JSON.stringify({
            imports: { [alias]: './' + entry, [oldAlias]: './' + script, '@code/story': './assets/code/story.ts' },
        }),
    );
    await put(
        root,
        tsFile,
        JSON.stringify({ compilerOptions: { paths: { [alias]: ['./' + entry], [oldAlias]: ['./' + script] } } }),
    );
    await put(
        root,
        'package.json',
        JSON.stringify({ scripts: { newTool: 'node tool.mjs' }, devDependencies: { lib: '2' } }),
    );
    await put(root, 'assets/boot/GameRoot.ts', 'new entry');
    await put(root, 'tests/core-lifecycle.test.ts', 'original distribution test');
    await put(target, 'tests/core-lifecycle.test.ts', 'custom test');
    await put(target, 'package.json', JSON.stringify({ scripts: { run: 'node mine' }, devDependencies: { lib: '1' } }));
    await put(target, 'assets/boot/GameRoot.ts', 'custom entry');
    await put(
        target,
        mapFile,
        JSON.stringify({ imports: { [oldAlias]: './' + script, '@code/story': './local/story.ts' } }),
    );
    await put(
        target,
        tsFile,
        '{\n  // keep this comment\n  "compilerOptions": {"strict": true, "paths": {"@code/story": ["./local/story.ts"],}},\n}',
    );
    return { ...fixture, original: await read(target, manifest) };
}

test('previews new aliases, exported contract changes and manual project work before applying only missing keys', async (t) => {
    const { root, target, original } = await upgradeCase(t);
    const oldConfig = await read(target, tsFile);
    const report = await upgradeFramework(root, target);
    assert.deepEqual(report.diagnostics, []);
    const plan = report.summary as any;
    assert.deepEqual(
        plan.migrations.map((v: any) => [v.file, v.key]),
        [
            [mapFile, alias],
            [tsFile, alias],
            [tsFile, oldAlias],
        ],
    );
    assert.deepEqual(plan.api.added, ['@forge/core#added', '@forge/kits/game#GameScore']);
    assert.deepEqual(plan.api.removed, ['@forge/core#removed']);
    assert.deepEqual(
        plan.api.changed.map((v: any) => v.name),
        ['@forge/core#Score'],
    );
    assert.match(plan.api.changed[0].before, /number/);
    assert.match(plan.api.changed[0].after, /string/);
    for (const file of ['package.json', 'assets/boot/GameRoot.ts', 'tests/core-lifecycle.test.ts'])
        assert(plan.advice.some((item: any) => item.file === file));
    assert.equal(await read(target, tsFile), oldConfig);
    assert.equal(await read(target, manifest), original);
    const result = await upgradeFramework(root, target, true);
    assert.deepEqual(result.diagnostics, []);
    const next = await read(target, tsFile);
    assert.match(next, /keep this comment/);
    assert.match(next, /"strict": true/);
    assert(next.includes('"@forge/kits/game": ["./' + entry + '"]'));
    assert.deepEqual(JSON.parse(await read(target, mapFile)).imports, {
        [alias]: './' + entry,
        [oldAlias]: './' + script,
        '@code/story': './local/story.ts',
    });
    assert.equal(await read(target, 'assets/boot/GameRoot.ts'), 'custom entry');
    assert.equal(await read(target, 'tests/core-lifecycle.test.ts'), 'custom test');
    assert.equal(JSON.parse(await read(target, 'package.json')).devDependencies.lib, '1');
    assert.equal(
        (result.summary as any).integrity.managedFiles,
        Object.keys((await frameworkLock(target)).files).length,
    );
    const again = await upgradeFramework(root, target, true);
    assert.deepEqual(again.diagnostics, []);
    assert.deepEqual((again.summary as any).migrations, []);
    assert.equal((again.summary as any).written, 0);
});

test('reports conflicting aliases in both files and refuses the entire upgrade', async (t) => {
    const { root, target, original } = await upgradeCase(t);
    await put(target, mapFile, JSON.stringify({ imports: { [alias]: './custom.ts' } }));
    await put(target, tsFile, JSON.stringify({ compilerOptions: { paths: { [alias]: ['./different.ts'] } } }));
    const report = await upgradeFramework(root, target, true);
    assert.deepEqual(
        report.diagnostics.map((item: any) => item.code),
        ['FORGE_UPGRADE_ALIAS_CONFLICT', 'FORGE_UPGRADE_ALIAS_CONFLICT'],
    );
    assert.equal(await read(target, manifest), original);
    await assert.rejects(read(target, entry), { code: 'ENOENT' });
    assert.match(await read(target, tsFile), /different/);
});

test('tracks hidden types across modules, re-exports and cycles without comparing private details', () => {
    const snapshot = (type: string) =>
        new Map([
            [entry, Buffer.from("export { getResult, Stable } from '../../core/value';")],
            [
                script,
                Buffer.from(
                    "import type { Payload } from './payload'; interface Result { value: Payload; next?: Result } export declare function getResult(): Result; export class Stable { private hidden!: Payload }",
                ),
            ],
            ['assets/forge/core/payload.ts', Buffer.from('export interface Payload { amount: ' + type + ' }')],
        ]);
    const aliases = { [alias]: entry };
    const mappings = { before: aliases, after: aliases };
    const { added, removed, changed } = apiChanges(snapshot('number'), snapshot('string'), mappings);
    assert.deepEqual([added, removed, changed.map((item) => item.name)], [[], [], [alias + '#getResult']]);
    assert.match(changed[0].before, /amount: number/);
    assert.match(changed[0].after, /amount: string/);
});

test('refuses to hide inherited aliases or migrate against a different resolution base', async (t) => {
    const { root, target, original } = await upgradeCase(t);
    const mapping = await read(target, mapFile);
    const config = '{"extends":"./shared.json"}';
    await put(target, tsFile, config);
    for (const baseUrl of ['./src', '.']) {
        const paths = { '@code/demo': ['./demo.ts'] };
        await put(target, 'shared.json', JSON.stringify({ compilerOptions: { baseUrl, paths } }));
        const result = await upgradeFramework(root, target, true);
        assert.equal(result.diagnostics[0]?.code, 'FORGE_UPGRADE_ALIAS_CONFLICT');
        assert.equal(await read(target, manifest), original);
        assert.equal(await read(target, mapFile), mapping);
        assert.equal(await read(target, tsFile), config);
    }
});

test('rechecks inherited aliases after writes and rolls back concurrent configuration drift', async (t) => {
    const { root, target, original } = await upgradeCase(t);
    const shared = 'shared.json';
    const config = '{"extends":"./shared.json"}';
    await put(target, tsFile, config);
    await put(target, shared, await read(root, tsFile));
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
        await rename(from, to);
        if (to === join(target, manifest)) await put(target, shared, '{}');
    });
    const result = await upgradeFramework(root, target, true);
    assert.match(result.diagnostics[0].message, /Alias integrity check failed/);
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, tsFile), config);
    assert.equal(await read(target, shared), '{}');
});

const guard = '.forge-upgrade.lock';
function interrupt(root: string, target: string, recover = false, file = manifest) {
    const driver = new URL('../tools/forge/framework-upgrade.mjs', import.meta.url);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const operation = file === manifest ? 'rename' : 'link';
    const code = `
        import fs from 'node:fs/promises';
        import {upgradeFramework} from ${JSON.stringify(driver.href)};
        const original=fs.${operation};
        fs.${operation}=async(from,to)=>{
            await original(from,to);
            if(to===${JSON.stringify(join(target, file))}) process.exit(83);
        };
        console.error(await upgradeFramework(...${JSON.stringify([root, target, true, { recover }])}));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env,
        encoding: 'utf8',
        windowsHide: true,
    });
    assert.equal(child.status, 83, child.stderr);
}

test('protects identical third-party files before installation and after replacement', async (t) => {
    for (const stop of [guard, added]) {
        const { root, target, original } = await setup(t);
        interrupt(root, target, false, stop);
        if (stop === added) await fs.unlink(join(target, added));
        await put(target, added, 'extra');
        for (const write of [false, true]) {
            const result = await upgradeFramework(root, target, write, { recover: true });
            assert.match(result.diagnostics[0]?.message, /ownership/);
            assert.equal(await read(target, added), 'extra');
            assert.equal(await read(target, manifest), original);
        }
        await fs.unlink(join(target, added));
        assert.equal((await upgradeFramework(root, target, true, { recover: true })).ok, true);
        if (stop === guard) assert.deepEqual(await fs.readdir(join(target, dirname(added))), []);
    }
});

test('reports cleanup warnings without losing the committed install or recovery result', async (t) => {
    const remove = fs.rmdir;
    t.mock.method(fs, 'rmdir', async (path: string) => {
        if (path.includes('.forge-upgrade-')) throw Error('EBUSY');
        return remove(path);
    });
    for (const recover of [false, true]) {
        const { root, target } = await setup(t);
        if (recover) interrupt(root, target);
        const result = await upgradeFramework(root, target, true, { recover });
        const summary = result.summary as any;
        assert.equal(result.ok, true);
        assert.equal(result.diagnostics[0].code, 'FORGE_UPGRADE_CLEANUP_WARNING');
        assert.equal(summary.written, recover ? 3 : 2);
        assert.deepEqual(await fs.readdir(summary.cleanupDirectory), []);
        assert.equal(await read(target, script), recover ? 'old\r\n' : 'new\n');
        await assert.rejects(read(target, guard), { code: 'ENOENT' });
    }
});

test('recovers after process exit at lock replacement and after a second interruption while restoring', async (t) => {
    const { root, target, original } = await upgradeCase(t);
    const oldTs = await read(target, tsFile),
        oldMap = await read(target, mapFile);
    interrupt(root, target);
    const pending = await upgradeFramework(root, target, true);
    assert.equal(pending.diagnostics[0].code, 'FORGE_UPGRADE_RECOVERY_REQUIRED');
    const dry = await upgradeFramework(root, target, false, { recover: true });
    assert.deepEqual(dry.diagnostics, []);
    assert((dry.summary as any).files.some((file: any) => file.path === entry && file.action === 'remove'));
    assert.notEqual(await read(target, manifest), original);
    interrupt(root, target, true);
    const destination = process.platform === 'win32' ? target.toUpperCase() : target;
    const result = await upgradeFramework(root, destination, true, { recover: true });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, tsFile), oldTs);
    assert.equal(await read(target, mapFile), oldMap);
    await assert.rejects(read(target, entry), { code: 'ENOENT' });
    assert(!(await fs.readdir(target)).some((file) => file.startsWith('.forge-')));
    assert.deepEqual((await upgradeFramework(root, target, true)).diagnostics, []);
});

test('refuses to overwrite edits or use corrupt backups during recovery', async (t) => {
    const { root, target } = await setup(t);
    interrupt(root, target);
    await put(target, script, 'edited after interruption');
    const result = await upgradeFramework(root, target, true, { recover: true });
    assert.match(result.diagnostics[0].message, /File changed/);
    assert.equal(await read(target, script), 'edited after interruption');
    assert.equal(await read(target, added), 'extra');
    const data = JSON.parse(await read(target, '.forge-upgrade.lock'));
    data.journal.changes[0].before = null;
    await put(target, '.forge-upgrade.lock', JSON.stringify(data));
    assert.equal((await upgradeFramework(root, target, true, { recover: true })).ok, false);
    assert.equal(await read(target, added), 'extra');
});

test('integrity verification catches concurrent changes to unchanged files and rolls back installed updates', async (t) => {
    const { root, target, original } = await setup(t);
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
        await rename(from, to);
        if (to === join(target, manifest)) await put(target, 'tools/forge/dev.mjs', 'new local work');
    });
    const report = await upgradeFramework(root, target, true);
    assert.match(report.diagnostics[0].message, /Integrity check failed/);
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, script), 'old\r\n');
    assert.equal(await read(target, 'tools/forge/dev.mjs'), 'new local work');
});

test('leaves a concurrently created file alone even when its bytes match the incoming file', async (t) => {
    const { root, target, original } = await setup(t);
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
        await rename(from, to);
        if (to === join(target, script)) await put(target, added, 'extra');
    });
    const result = await upgradeFramework(root, target, true);
    assert.match(result.diagnostics[0].message, /File changed during upgrade/);
    assert.equal(await read(target, added), 'extra');
    assert.equal(await read(target, manifest), original);
    assert.equal(await read(target, script), 'old\r\n');
});
