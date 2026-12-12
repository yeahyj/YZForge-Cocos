import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { entry, source, fixture } from './helpers/feature-fixture';

test('new previews both bundles, lists metadata and installer, and does not contact Creator', async (t) => {
    const f = await fixture(t);
    for (const [kind, id, layer] of [
        ['popup', 'lobby.settings', 'popup'],
        ['slice', 'battle.round', 'page'],
        ['page', 'battle.round', 'page'],
    ]) {
        const result = await runForgeCli(['new', kind, id], f.root);
        assert.deepEqual(result.diagnostics, []);
        const plan = result.summary as any;
        assert.equal(plan.dryRun, true);
        assert.equal(plan.written, false);
        assert.equal(plan.layer, layer);
        assert(plan.registration.entry.endsWith('ModuleEntry.ts'));
        assert(plan.files.some((file: any) => file.meta === plan.prefab + '.meta'));
        assert.equal(f.exists(plan.prefab), false);
        assert.equal(f.exists(plan.tests[0]), false);
    }
    const popup = await runForgeCli(['new', 'slice', 'battle.settings', '--layer', 'popup', '--dry-run'], f.root);
    assert.equal((popup.summary as any).layer, 'popup');
    assert.equal(await f.read(entry), source);
});

test('CLI rejects malformed generator arguments and missing command targets before any editor call', async (t) => {
    const f = await fixture(t);
    for (const args of [
        ['new', 'popup'],
        ['new', 'popup', '../test'],
        ['new', 'store', 'battle.con'],
        ['new', 'page', 'lobby.a/b'],
        ['new', 'slice', 'lobby.x', '--layer', 'dialog'],
        ['new', 'store', 'lobby.x', '--layer', 'page'],
        ['new', 'store', 'TestStore', '--dry-run', '--write'],
        ['new', 'popup', 'lobby.foo', '--editor'],
        ['explain', '--context'],
        ['test'],
        ['impact'],
        ['replay'],
        ['inspect', 'foo'],
        ['doctor', '--url', 'http://localhost'],
    ]) {
        const result = await runForgeCli(args, f.root);
        assert.equal(result.diagnostics[0]?.code, 'FORGE_CLI_ARGS', args.join(' '));
    }
});

test('new detects existing keys, orphan meta and unsafe installers without touching earlier work', async (t) => {
    const f = await fixture(t);
    await f.write(
        'assets/code/shared/contracts/existing.ts',
        "import {defineViewKey as key} from '@forge/contracts';const old=key('lobby.settings','popup');",
    );
    await f.write('assets/code/shared/contracts/lobby-settings.ts.meta', 'orphan');
    await f.write(entry, source.replace('installViews(ctx', 'if(enabled) installViews(ctx'));
    const result = await f.generate('popup', 'lobby.settings');
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics.length, 3);
    assert(result.diagnostics.every((d) => d.code === 'FORGE_NEW_CONFLICT'));
    assert.deepEqual(f.operations, []);
});

test('new resolves shared constants and aliased key declarations before contacting Creator', async (t) => {
    const f = await fixture(t);
    await f.write(
        'assets/code/shared/contracts/ids.ts',
        "export const ids = Object.freeze({ settings: 'lobby.settings' });",
    );
    const existing = 'assets/code/shared/contracts/menu.ts';
    await f.write(
        existing,
        `import { defineAssetKey as asset, defineViewKey } from '@forge/contracts';
        import { ids } from './ids';
        const ID: string = 'lobby/settings-prefab';
        export const Menu = asset(ID, 'res-lobby', 'prefabs/Menu', 'Prefab');
        export const Settings = defineViewKey(ids.settings, 'popup');`,
    );
    const result = await f.generate('popup', 'lobby.settings');
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map((issue) => issue.message).sort(), [
        'Already declared: lobby.settings',
        'Already declared: lobby/settings-prefab',
    ]);
    assert(result.diagnostics.every((issue) => issue.code === 'FORGE_NEW_CONFLICT'));
    assert.deepEqual(f.operations, []);
    assert.equal(await f.read(entry), source);
});

test('new refuses to replace another generator’s staging file or a pending installer update', async (t) => {
    const f = await fixture(t);
    await f.write('.forge-new-lobby.tmp', 'independent work');
    const result = await f.generate('page', 'lobby.settings');
    assert.equal(result.diagnostics[0].code, 'FORGE_NEW_CONFLICT');
    assert.equal(await f.read('.forge-new-lobby.tmp'), 'independent work');
    assert.equal(await f.read(entry), source);
    assert.deepEqual(f.operations, []);
});

test('new creates complete slices and a standalone store, and registration is discoverable and repeat-safe', async (t) => {
    const f = await fixture(t);
    const tests = [];
    for (const [kind, id] of [
        ['popup', 'lobby.settings'],
        ['page', 'battle.round'],
        ['store', 'PlayerStore'],
    ]) {
        const result = await f.generate(kind, id);
        assert.deepEqual(result.diagnostics, []);
        assert.equal((result.summary as any).written, true);
        tests.push(f.path((result.summary as any).tests[0]));
        const calls = f.operations.length;
        const again = await f.generate(kind, id);
        assert.equal(again.ok, false);
        assert.equal(f.operations.length, calls);
    }
    assert.match(await f.read(entry), /keep this comment/);
    assert.match(await f.read(entry), /LobbySettingsPopupView/);
    const explain = await runForgeCli(['explain', 'lobby.settings'], f.root);
    assert.deepEqual(explain.diagnostics, []);
    const view = (explain.summary as any).view;
    assert.equal(view.entry, entry);
    assert.deepEqual(view.tests, ['tests/lobby-settings.test.ts']);
    const context = await runForgeCli(['explain', 'lobby.settings', '--context'], f.root);
    assert.deepEqual(context.diagnostics, []);
    assert.equal((context.summary as any).view.entry, entry);
    for (const [id, file] of [
        ['battle.round', 'tests/battle-round.test.ts'],
        ['PlayerStore', 'tests/lobby-player.test.ts'],
    ]) {
        const selected = await runForgeCli(['test', id, '--dry-run'], f.root);
        assert.deepEqual(selected.diagnostics, []);
        assert.deepEqual((selected.summary as any).tests, [file]);
    }
    assert.match(await f.read(view.binding), /get btnClose\(\): Button/);
    assert.match(await f.read(view.source), /this.bindText\(this.lblTitle, vm.title\)/);
    assert(f.exists('assets/code/lobby/player/PlayerStore.ts'));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const output = execFileSync(
        process.execPath,
        [
            '--import',
            new URL('../tools/forge/register-tests.mjs', import.meta.url).href,
            '--test',
            '--test-reporter=tap',
            ...tests,
        ],
        { env, encoding: 'utf8' },
    );
    assert.match(output, /# pass 3\b/);
});

test('failed binding validation undoes the registration and every asset created during the operation', async (t) => {
    const f = await fixture(t);
    f.hooks.corrupt = true;
    const result = await f.generate('popup', 'lobby.settings');
    assert.deepEqual(
        result.diagnostics.map((d) => d.code),
        ['FORGE_NEW_WRITE'],
    );
    assert.match(result.diagnostics[0].message, /FORGE_BINDING_STALE/);
    assert.equal(await f.read(entry), source);
    assert.equal(f.exists('assets/res/lobby/prefabs'), false);
    assert.equal(f.exists('assets/code/lobby/settings'), false);
    assert.equal(f.exists('assets/code/shared/contracts/lobby-settings.ts'), false);
    assert.equal(f.exists('tests/lobby-settings.test.ts'), false);
});

test('rollback keeps the generated slice when another writer edits its installed registration', async (t) => {
    const f = await fixture(t);
    f.hooks.onRefresh = async (path) => {
        assert.equal(path, entry);
        const installed = await f.read(entry);
        assert.match(installed, /LobbySettingsPopupView/);
        await f.write(entry, installed + '// independent change\n');
    };
    const result = await f.generate('popup', 'lobby.settings');
    assert.deepEqual(
        result.diagnostics.map((d) => d.code),
        ['FORGE_NEW_WRITE', 'FORGE_NEW_ROLLBACK'],
    );
    assert.match(await f.read(entry), /LobbySettingsPopupView[\s\S]+independent change/);
    const summary = result.summary as {
        retained: string[];
        rolledBack: string[];
        files: { path: string; meta?: string }[];
    };
    assert.deepEqual(summary.rolledBack, []);
    assert.deepEqual(
        summary.retained,
        summary.files.map((file) => file.path),
    );
    for (const file of summary.files) {
        assert(f.exists(file.path), file.path);
        if (file.meta) assert(f.exists(file.meta), file.meta);
    }
    assert.deepEqual((await runForgeCli(['explain', 'lobby.settings'], f.root)).diagnostics, []);
});

test('rollback preserves edited files and existing folders while refusing to overwrite concurrent installer edits', async (t) => {
    const f = await fixture(t);
    const file = 'assets/code/lobby/settings/LobbySettingsStore.ts';
    const neighbor = 'assets/code/lobby/settings/Existing.ts';
    await f.write(neighbor, 'const original=true;');
    f.hooks.beforeScene = async () => {
        await f.write(file, '// external change');
        await f.write(entry, '// new installer');
    };
    const result = await f.generate('popup', 'lobby.settings');
    assert.deepEqual(
        result.diagnostics.map((d) => d.code),
        ['FORGE_NEW_WRITE', 'FORGE_NEW_ROLLBACK'],
    );
    assert.equal(await f.read(file), '// external change');
    assert.equal(await f.read(neighbor), 'const original=true;');
    assert.equal(await f.read(entry), '// new installer');
    assert.equal(f.exists('assets/res/lobby/prefabs'), false);
    assert.equal(f.exists('tests/lobby-settings.test.ts'), false);
});

test('AssetDB failure mid-create rolls back only confirmed files', async (t) => {
    const f = await fixture(t);
    f.hooks.onCreate = async (rel) => {
        if (rel.endsWith('ViewModel.ts')) throw Error('Import failed');
    };
    const result = await f.generate('popup', 'lobby.settings');
    assert.deepEqual(
        result.diagnostics.map((d) => d.code),
        ['FORGE_NEW_WRITE'],
    );
    assert.match(result.diagnostics[0].message, /Import failed/);
    assert.equal(f.exists('assets/code/lobby/settings'), false);
    assert.equal(f.exists('assets/code/shared/contracts/lobby-settings.ts.meta'), false);
    assert.equal(f.exists('tests/lobby-settings.test.ts'), false);
    assert.equal(await f.read(entry), source);
});
