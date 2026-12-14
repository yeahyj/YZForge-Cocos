import assert from 'node:assert/strict';
import { link, rename, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { readProjectAliases } from '../tools/forge/module-resolution.mjs';
import { createProjectGuidance } from '../tools/forge/project-guidance.mjs';
import { fixture } from './helpers/feature-fixture';

const author = '.agents/skills/forge-authoring/SKILL.md';
const recording = 'tests/scenarios/menu.json';

async function project(t: TestContext) {
    const f = await fixture(t, {
        defaultDomain: 'town',
        features: { 'assets/code/world': 'world-code', 'assets/code/town': 'town-code' },
        resourceBundles: { 'assets/res/town': 'town-art' },
    });
    const config = JSON.parse(await f.read('forge.config.json'));
    await f.write(recording, JSON.stringify({ version: 1, steps: [{ frames: 1 }] }));
    await f.write('tests/scenarios/incomplete.json', '{}');
    await f.write(author, '# Forge authoring\n');
    const call = (...args: string[]) => runForgeCli(args, f.root);
    const inspect = async (...args: string[]) => {
        const report = await call(...args);
        assert.deepEqual(report.diagnostics, []);
        return report.summary as Record<string, any>;
    };
    return { ...f, call, inspect, config };
}

test('context and capabilities derive commands, entry points, playback and public APIs from this project', async (t) => {
    const f = await project(t);
    assert.deepEqual((await f.generate('popup', 'town.menu')).diagnostics, []);
    f.config.preview = { home: 'town.menu' };
    await f.write('forge.config.json', JSON.stringify(f.config));
    const context = await f.inspect('context');
    assert.deepEqual(context.domains, ['world', 'town']);
    assert.equal(context.defaultDomain, 'town');
    assert.deepEqual(context.scenarios, [recording]);
    assert.equal(context.commands.replay, 'npm run forge -- replay ' + recording);
    assert.equal(context.commands.plan, 'npm run forge -- plan town.menu');
    assert.equal(context.commands.newPopup, 'npm run forge -- new popup town.settings --empty --dry-run');
    assert.equal(context.views[0].entry, 'assets/code/town/TownModuleEntry.ts');
    await f.write('assets/code/town/settings/notes.md', 'Reserved directory');
    assert.equal(
        (await f.inspect('context')).commands.newPopup,
        'npm run forge -- new popup town.preferences --empty --dry-run',
    );
    const actions = await f.inspect('capabilities');
    assert.equal(actions.project.editorConfig, false);
    assert.equal(actions.project.sourceTemplates, false);
    assert.equal(actions.commands.fix.options['--write'], 'boolean');
    assert(actions.entries.find((entry: any) => entry.entry === '@forge/contracts').exports.includes('defineViewKey'));
    await unlink(f.path(recording));
    assert.equal((await f.inspect('context')).commands.replay, undefined);
    f.config.preview.home = 'missing';
    await f.write('forge.config.json', JSON.stringify(f.config));
    const invalid = await f.call('context');
    assert.equal(invalid.diagnostics[0].code, 'FORGE_CONTEXT_HOME_MISSING');
    assert.equal((invalid.summary as any).commands.plan, undefined);
    for (const args of [
        ['context', 'town.menu', 'extra'],
        ['capabilities', 'extra'],
        ['fix', '--write', '--dry-run'],
    ]) {
        assert.equal((await f.call(...args)).diagnostics[0].code, 'FORGE_CLI_ARGS');
    }
});

test('popup suggestions use the actual dry run including predeclared keys and installer conflicts', async (t) => {
    const f = await project(t);
    assert.ok((await f.generate('popup', 'town.menu')).ok);
    await f.write(
        'assets/code/shared/contracts/navigation.ts',
        "import {defineViewKey} from '@forge/contracts'; export const settings = defineViewKey('town.settings','popup');",
    );
    const operations = f.operations.length;
    const context = await f.inspect('context');
    assert.equal(context.commands.newPopup, 'npm run forge -- new popup town.preferences --empty --dry-run');
    await f.inspect(...context.commands.newPopup.split(' ').slice(4));
    await createProjectGuidance(f.root, f.config);
    assert.match(await f.read('AGENTS.md'), /new popup town.preferences/);
    await f.write('.forge-new-town.tmp', 'busy');
    assert.equal((await f.inspect('context')).commands.newPopup, undefined);
    assert.equal(f.operations.length, operations);
});

test('plan recognizes a newly exported table before a view depends on it', async (t) => {
    const f = await project(t);
    assert.deepEqual((await f.generate('popup', 'town.menu')).diagnostics, []);
    const path = 'assets/res/town/config/stock.json';
    const outputManifest = 'project-settings/luban/outputs.json';
    await f.write('forge.config.json', JSON.stringify({ ...f.config, luban: { outputManifest } }));
    await f.write(path, '[]');
    await f.write(outputManifest, JSON.stringify({ 'json/stock.json': { path } }));
    const plan = await f.inspect('plan', 'stock.json');
    assert.deepEqual(plan.author, ['config-tables/']);
    assert.deepEqual(plan.generated, [path]);
    assert.deepEqual(plan.affected, [path]);
    assert.deepEqual(plan.views, []);
    assert.equal(plan.steps[0], 'npm run forge -- table');
    assert.equal(plan.editor.required, false);
});

test('a source table and its projections plan every consumer and verification step of the same workbook', async (t) => {
    const f = await project(t);
    const conf = 'project-settings/luban/luban.conf',
        outputManifest = 'project-settings/luban/outputs.json';
    const source = 'assets/res/town/config/stock.json',
        projection = 'assets/res/town/config/prices.json';
    const outputs = [projection, source];
    await f.write(
        conf,
        JSON.stringify({
            dataDir: '../../config-tables',
            schemaFiles: [{ type: 'table', fileName: '__tables__.xlsx' }],
        }),
    );
    const xlsx = createRequire(import.meta.url)('xlsx-populate') as typeof import('./helpers/workbook');
    const book = await xlsx.fromBlankAsync();
    book.sheet(0)
        .cell('A1')
        .value([
            ['##var', 'full_name', 'input', 'index', 'mode', 'output'],
            ['', 'TbStock', 'stock.xlsx', 'id', 'map', 'stock'],
            ['', 'TbOther', 'other.xlsx', 'id', 'map', 'other'],
        ]);
    await book.toFileAsync(f.path('project-settings/luban/__tables__.xlsx'));
    await f.write('config-tables/stock.xlsx', '');
    await f.write(
        outputManifest,
        JSON.stringify({
            'json/stock.json': { path: source },
            'json/prices.json': { path: projection },
            'json/other.json': { path: 'assets/res/town/config/other.json' },
        }),
    );
    await f.write(
        'forge.config.json',
        JSON.stringify({ ...f.config, luban: { conf, outputManifest, projections: { prices: { source: 'stock' } } } }),
    );
    for (const name of ['stock', 'prices']) {
        const created = await f.generate('popup', 'town.' + name);
        assert.deepEqual(created.diagnostics, []);
        const popup = 'assets/code/town/' + name + '/Town' + name[0].toUpperCase() + name.slice(1) + 'Popup.ts';
        const key = "defineAssetKey('town/" + name + "', 'town-art', 'config/" + name + "', 'JsonAsset')";
        await f.write('assets/res/town/config/' + name + '.json', '[]');
        await f.write(
            popup,
            "import {defineAssetKey} from '@forge/contracts';\n" +
                (await f.read(popup)).replace('tests: [', 'tables: { value:[' + key + ', Object] }, tests: ['),
        );
    }
    for (const target of [...outputs, 'config-tables/stock.xlsx']) {
        const plan = await f.inspect('plan', target);
        assert.deepEqual(plan.author, ['config-tables/stock.xlsx']);
        assert.deepEqual(plan.table.outputs, outputs);
        assert.deepEqual(plan.views, ['town.prices', 'town.stock']);
        assert.deepEqual(plan.tests, ['tests/town-prices.test.ts', 'tests/town-stock.test.ts']);
        assert.ok(plan.review.includes('forge.config.json'));
        for (const output of outputs) {
            assert.ok(plan.affected.includes(output));
            assert.ok(plan.generated.includes(output));
        }
        assert.deepEqual(plan.directViews, [target === projection ? 'town.prices' : 'town.stock']);
        assert.deepEqual(plan.relatedViews, [target === projection ? 'town.stock' : 'town.prices']);
        assert.deepEqual(
            plan.verify.filter((c: string) => c.startsWith('npm run forge -- test ')),
            ['npm run forge -- test config-tables/stock.xlsx'],
        );
        assert.deepEqual(plan.steps, ['npm run forge -- table', ...plan.verify]);
        assert.ok(!plan.generated.includes('config-tables/stock.xlsx'));
        for (const other of [await f.inspect('impact', target), await f.inspect('test', target, '--dry-run')]) {
            assert.deepEqual(other.views, plan.views);
            assert.deepEqual(other.tests, plan.tests);
            assert.equal(other.table.workbook, plan.author[0]);
        }
    }
});

test('alias checks and both writers reject a non-root base, even with identical names at both locations', async (t) => {
    const f = await project(t);
    const config = JSON.parse(await f.read('tsconfig.json'));
    config.compilerOptions.paths['@same'] = ['./assets/forge/contracts.ts'];
    await f.write('src/assets/forge/contracts.ts', 'export const different=true;');
    await f.write('base.json', JSON.stringify({ compilerOptions: { baseUrl: './src' } }));
    const before = await f.read('import-map.json');
    for (const sample of [
        { compilerOptions: { ...config.compilerOptions, baseUrl: './src' } },
        { ...config, extends: './base.json' },
        { ...config, extends: './missing.json' },
    ]) {
        await f.write('tsconfig.json', JSON.stringify(sample));
        const errors: { code: string }[] = [];
        await readProjectAliases(f.root, errors);
        assert.ok(errors.some((issue) => issue.code === 'FORGE_ALIAS_CONFIG'));
        for (const args of [
            ['fix', '--write'],
            ['check', '--fix'],
        ]) {
            assert.equal((await f.call(...args)).diagnostics[0].code, 'FORGE_FIX_UNSAFE');
            assert.equal(await f.read('import-map.json'), before);
        }
    }
    await f.write('tsconfig.json', JSON.stringify({ ...config, extends: './temp/tsconfig.cocos.json' }));
    assert.deepEqual((await f.inspect('fix')).changes[0].additions, { '@same': './assets/forge/contracts.ts' });
    await f.write('base.json', JSON.stringify(config));
    const child = JSON.stringify({ extends: './base.json' });
    await f.write('tsconfig.json', child);
    assert.deepEqual((await f.inspect('fix', '--write')).written, ['import-map.json']);
    assert.equal(await f.read('tsconfig.json'), child);
    const errors: { code: string }[] = [];
    await readProjectAliases(f.root, errors);
    assert.deepEqual(errors, []);
});

test('fix previews and applies only missing valid aliases, preserving conflicts, unrelated keys and project code', async (t) => {
    const f = await project(t);
    await createProjectGuidance(f.root, f.config);
    const map = JSON.parse(await f.read('import-map.json'));
    map.imports['@existing'] = './assets/forge/contracts.ts';
    map.scopes = { './assets/': { another: './preserve.ts' } };
    const config = JSON.parse(await f.read('tsconfig.json'));
    Object.assign(config.compilerOptions.paths, {
        '@added': ['./assets/forge/contracts.ts'],
        '@folder/*': ['./assets/forge/*'],
        '@missing': ['./assets/missing.ts'],
        '@existing': ['./assets/forge/runtime/cocos-views.ts'],
        '@outside': ['../outside.ts'],
        '@ambiguous': ['./a.ts', './b.ts'],
    });
    const before = JSON.stringify(map);
    await f.write('import-map.json', before);
    const originalTS = '// keep this configuration comment\n' + JSON.stringify(config);
    await f.write('tsconfig.json', originalTS);
    const aliases = { '@added': './assets/forge/contracts.ts', '@folder/': './assets/forge/' };
    const plan = await f.inspect('fix');
    assert.equal(plan.dryRun, true);
    assert.deepEqual(plan.written, []);
    assert.deepEqual(plan.changes, [{ file: 'import-map.json', action: 'mirror-aliases', additions: aliases }]);
    assert.deepEqual(plan.skipped.map((entry: any) => entry.alias).sort(), [
        '@ambiguous',
        '@existing',
        '@missing',
        '@outside',
    ]);
    assert.equal(await f.read('import-map.json'), before);
    assert.deepEqual(await f.inspect('fix', '--dry-run'), plan);
    const written = await f.inspect('fix', '--write');
    assert.deepEqual(written.written, ['import-map.json']);
    assert.deepEqual(JSON.parse(await f.read('import-map.json')), { ...map, imports: { ...map.imports, ...aliases } });
    assert.equal(await f.read('tsconfig.json'), originalTS);
    assert.deepEqual((await f.inspect('fix', '--write')).changes, []);
    assert.deepEqual(f.operations, []);
});

test('fix refreshes only intact generated project sections, preserving surrounding edits and customized skills', async (t) => {
    const f = await project(t);
    await createProjectGuidance(f.root, f.config);
    const agents = (await f.read('AGENTS.md')).replaceAll('\n', '\r\n') + '\r\nTeam rule.\r\n';
    assert.match(agents, /new popup town.settings/);
    assert.match(agents, /menu\.json/);
    await f.write('AGENTS.md', agents);
    const custom = (await f.read(author)).replace('town.settings', 'town.custom');
    await f.write(author, custom);
    await rename(f.path(recording), f.path('tests/scenarios/open.json'));
    const preview = await f.inspect('fix');
    assert.deepEqual(preview.changes, [{ file: 'AGENTS.md', action: 'refresh-guidance' }]);
    assert.equal(preview.guidance.commands.replay, 'npm run forge -- replay tests/scenarios/open.json');
    assert.equal(preview.skipped[0].file, author);
    assert.equal(await f.read('AGENTS.md'), agents);
    const applied = await f.inspect('fix', '--write');
    assert.deepEqual(applied.written, ['AGENTS.md']);
    assert.equal(await f.read(author), custom);
    const updated = await f.read('AGENTS.md');
    assert(updated.includes('tests/scenarios/open.json'));
    assert(!updated.includes('menu.json'));
    assert(updated.endsWith('\r\nTeam rule.\r\n'));
    assert.deepEqual((await f.inspect('fix')).changes, []);
    await f.write('AGENTS.md', 'My rules only.\n');
    assert.deepEqual((await f.inspect('fix', '--write')).written, []);
    assert.equal(await f.read('AGENTS.md'), 'My rules only.\n');
});

test('fix blocks all writes on unsafe files or duplicate JSON keys', async (t) => {
    const f = await project(t);
    await createProjectGuidance(f.root, f.config);
    const guide = await f.read('AGENTS.md');
    await unlink(f.path(recording));
    const duplicate = '{"imports":{"@duplicate":"first","@duplicate":"second"}}';
    await f.write('import-map.json', duplicate);
    const failed = await f.call('fix', '--write');
    assert.equal(failed.diagnostics[0].code, 'FORGE_FIX_UNSAFE');
    assert.equal((await f.call('check', '--fix')).diagnostics[0].code, 'FORGE_FIX_UNSAFE');
    assert.equal(await f.read('AGENTS.md'), guide);
    assert.equal(await f.read('import-map.json'), duplicate);
    await f.write('import-map.json', '{"imports":{}}');
    await link(f.path('import-map.json'), f.path('linked.json'));
    const unsafe = await f.call('fix', '--write');
    assert.equal(unsafe.diagnostics[0].code, 'FORGE_FIX_UNSAFE');
    assert.equal((await f.call('check', '--fix')).diagnostics[0].code, 'FORGE_FIX_UNSAFE');
    assert.equal(await f.read('import-map.json'), '{"imports":{}}');
    assert.equal(await f.read('linked.json'), '{"imports":{}}');
    assert.equal(await f.read('AGENTS.md'), guide);
});
