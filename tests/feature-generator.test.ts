import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { auditForgeProject } from '../tools/forge/bundle-audit.mjs';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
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
        ['gameplay', 'battle.puzzle'],
    ]) {
        const result = await f.generate(kind, id);
        assert.deepEqual(result.diagnostics, []);
        assert.equal((result.summary as any).written, true);
        if (kind === 'gameplay') {
            const { commands, next } = result.summary as any;
            assert.equal(commands.test, 'npm run forge -- test tests/battle-puzzle.test.ts');
            assert.ok(next.includes(commands.test));
            const selected = await runForgeCli([...commands.test.split(' ').slice(4), '--dry-run'], f.root);
            assert.deepEqual(selected.diagnostics, []);
            assert.deepEqual((selected.summary as any).tests, ['tests/battle-puzzle.test.ts']);
        }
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
    runGeneratedTests(tests);
});

function runGeneratedTests(tests: string[]) {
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
    assert.match(output, new RegExp('# pass ' + tests.length + '\\b'));
}

test('new --empty follows configured domains and resource names, keeping the slice usable without counter code', async (t) => {
    const f = await fixture(t, {
        defaultDomain: 'town-hall',
        features: { 'assets/code/world': 'world-scripts', 'assets/code/town-hall': 'town-scripts' },
        resourceBundles: { 'assets/res/town-hall': 'town-art' },
    });
    const plan = await runForgeCli(['new', 'slice', 'town-hall.settings', '--layer', 'popup', '--empty'], f.root);
    assert.deepEqual(plan.diagnostics, []);
    assert.equal((plan.summary as any).empty, true);
    assert.match((plan.summary as any).next[1], /--layer popup --empty --write$/);
    for (const id of ['lobby.profile', 'world.profile']) {
        const invalid = await f.generate('popup', id, '--empty');
        assert.equal(invalid.diagnostics[0].code, 'FORGE_CLI_ARGS');
    }
    assert.deepEqual(f.operations, []);
    const popup = await f.generate('popup', 'town-hall.settings', '--empty');
    const store = await f.generate('store', 'PlayerStore', '--empty');
    assert.deepEqual(popup.diagnostics, []);
    assert.deepEqual(store.diagnostics, []);
    assert(f.exists('assets/code/town-hall/player/PlayerStore.ts'));
    const explain = await runForgeCli(['explain', 'town-hall.settings'], f.root);
    assert.deepEqual(explain.diagnostics, []);
    const view = (explain.summary as any).view;
    assert.equal(view.entry, 'assets/code/town-hall/TownHallModuleEntry.ts');
    assert.match(await f.read('assets/code/shared/contracts/town-hall-settings.ts'), /town-art/);
    assert.match(await f.read(view.binding), /get btnClose/);
    for (const path of [view.source, view.binding, view.prefab, 'assets/code/town-hall/player/PlayerStore.ts'])
        assert.doesNotMatch(await f.read(path), /btnAdd|btn_add|increment|\.count\(/);
    runGeneratedTests([f.path('tests/town-hall-player.test.ts'), f.path('tests/town-hall-settings.test.ts')]);
});

test('new refuses ambiguous bundle assignments and invalid default domains before writing', async (t) => {
    const features = { 'assets/code/island': 'logic' };
    for (const layout of [
        { features, defaultDomain: 'other', resourceBundles: { 'assets/res/island': 'art' } },
        { features, resourceBundles: { 'assets/res/island': 'logic' } },
    ]) {
        const f = await fixture(t, layout);
        const invalid = await f.generate('store', 'PlayerStore');
        assert.equal(invalid.diagnostics[0].code, 'FORGE_CLI_ARGS');
        assert.deepEqual(f.operations, []);
    }
});

test('blank domains accept only the bootstrap scene and empty installers while retaining cross-bundle checks', async (t) => {
    const layout = {
        boot: 'assets/boot',
        features: { 'assets/code/world': 'world-logic', 'assets/code/town': 'town-logic' },
        resourceBundles: { 'assets/res/world': 'world-art', 'assets/res/town': 'town-art' },
    };
    const f = await fixture(t, layout);
    const gameBindings = {
        scripts: ['assets/boot/**/*.ts', 'assets/code/**/*.ts'],
        assets: ['assets/boot/**/*.scene', 'assets/res/**/*.prefab'],
    };
    await f.write('forge.config.json', JSON.stringify({ layout, gameBindings }));
    await f.write('settings/v2/packages/builder.json', JSON.stringify({ bundleConfig: { custom: { local: {} } } }));
    for (const [dir, bundleName] of Object.entries({ ...layout.features, ...layout.resourceBundles })) {
        await f.write(
            dir + '.meta',
            JSON.stringify({ userData: { isBundle: true, bundleName, bundleConfigID: 'local' } }),
        );
    }
    for (const suffix of ['', '.meta']) {
        const path = 'assets/boot/Bootstrap.scene' + suffix;
        await f.write(path, await readFile(new URL('../' + path, import.meta.url), 'utf8'));
    }
    await f.write(
        'assets/boot/Project.ts',
        "loadInstaller('world-logic','world.WorldModuleEntry'); loadInstaller('town-logic','town.TownModuleEntry');",
    );
    const audit = await auditGameBindings(f.root, gameBindings, undefined, layout);
    assert.deepEqual(audit.diagnostics, []);
    assert.equal(audit.declarations.size, 0);
    assert.deepEqual((await auditForgeProject(f.root)).diagnostics, []);
    const inferred = await runForgeCli(['new', 'store', 'SessionStore'], f.root);
    assert.equal((inferred.summary as any).domain, 'world');
    await f.write('assets/code/world/Head.ts', "import type { TownModuleEntry } from '../town/TownModuleEntry';");
    await f.write('assets/boot/Bad.ts', "import '../code/town/TownModuleEntry.ts';");
    const broken = await auditForgeProject(f.root);
    assert.deepEqual(broken.diagnostics.map((issue) => issue.code).sort(), [
        'FORGE_BOOT_IMPORTS_FEATURE_BUNDLE',
        'FORGE_CROSS_BUNDLE_IMPORT',
    ]);
    await f.write('forge.config.json', JSON.stringify({ layout: { ...layout, defaultDomain: 'missing' } }));
    assert((await auditForgeProject(f.root)).diagnostics.some((issue) => issue.code === 'FORGE_BUNDLE_LAYOUT_INVALID'));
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
