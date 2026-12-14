import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
import { auditForgeProject } from '../tools/forge/bundle-audit.mjs';
import { frameworkHelpers, frameworkTests, isFrameworkTest } from '../tools/forge/framework-tests.mjs';
import { validateScenario } from '../tools/forge/preview-replay.mjs';

test('create preflights paths and refuses overwrites or nested source assets', async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'forge-create-check-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    for (const args of [
        [parent],
        [join(parent, 'a'), '--template', 'invalid'],
        ['assets/new-project'],
        ['../x', '--write'],
    ]) {
        const result = await runForgeCli(['create', ...args]);
        assert.equal(result.ok, false);
    }
    if (process.platform === 'win32') {
        const missing = Array.from('ZYXWVUTSRQPONMLKJIHGFEDC', (letter) => letter + ':/').find(
            (path) => !existsSync(path),
        );
        if (missing) assert.equal((await runForgeCli(['create', missing + 'game', '--dry-run'])).ok, false);
    }
    const result = await runForgeCli(['create', join(parent, 'ok'), '--dry-run']);
    assert.equal(result.ok, true);
    assert.deepEqual(await readdir(parent), []);
    const name = parent.slice(dirname(parent).length + 1);
    const sibling = await runForgeCli(['create', name, '--dry-run']);
    assert.ok('target' in sibling.summary);
    assert.equal(sibling.summary.target, join(dirname(process.cwd()), name));
});

test('each template has a unique identity, valid registrations, isolated tools and runnable scenarios', async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'forge-create-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const ids = new Set<string>(),
        prefixes = new Set<string>();
    for (const template of ['blank', 'puzzle', 'courier', 'orchard']) {
        const orchard = template === 'orchard',
            root = join(parent, template);
        const report = await runForgeCli(['create', root, '--template', template]);
        assert.deepEqual(report.diagnostics, []);
        const read = (path: string) => readFile(join(root, path), 'utf8');
        const cfg = JSON.parse(await read('forge.config.json'));
        const pkg = JSON.parse(await read('package.json'));
        ids.add(pkg.uuid);
        prefixes.add(cfg.savePrefix);
        assert.ok((await read('assets/boot/Project.ts')).includes(cfg.savePrefix));
        assert.equal(cfg.template, template);
        const tests = await readdir(join(root, 'tests'));
        assert.deepEqual(tests.filter(isFrameworkTest).sort(), [...frameworkTests].sort());
        for (const path of [
            '.git',
            'funplay-cocos-mcp.config.json',
            'node_modules',
            'temp',
            'templates',
            'tools/luban/.dotnet',
            'tests/projects.test.ts',
        ])
            await assert.rejects(stat(join(root, path)), { code: 'ENOENT' });
        if (!orchard) {
            for (const path of [
                'assets/code/battle',
                'assets/code/shared/wallet',
                'tools/forge/samples',
                'tests/sample-game.test.ts',
            ])
                await assert.rejects(stat(join(root, path)), { code: 'ENOENT' });
            assert.doesNotMatch(await read('assets/code/shared/contracts/cfg/schema.ts'), /ShopItem|TbCrops/);
            assert.doesNotMatch(await read('import-map.json'), /WalletLedger|battle-contract/);
        }
        const scenario = JSON.parse(await read('tests/scenarios/' + (orchard ? 'shop' : 'start') + '.json'));
        assert.ok(validateScenario(scenario).length > 0);
        for (const path of ['AGENTS.md', '.agents/skills/forge-authoring/SKILL.md']) {
            const guide = await read(path);
            assert(guide.includes('plan ' + cfg.preview.home));
            assert(guide.includes('fuzz --seed 42 --rounds 8 --dry-run'));
            assert(guide.includes('replay tests/scenarios/' + (orchard ? 'shop' : 'start') + '.json'));
            assert(guide.includes('code-lobby'));
            if (orchard) assert(guide.includes('code-battle'));
            else assert.doesNotMatch(guide, /battle|shop\.json|AccountStore|TbCrops|TbShopItems/);
        }
        for (const path of [
            '.agents/skills/forge-cocos-mcp/SKILL.md',
            '.agents/skills/forge-cocos-mcp/references/preview-input-and-readiness.md',
        ])
            assert.doesNotMatch(await read(path), /`[A-Za-z]:[\\/]/);
        if (!orchard)
            assert.doesNotMatch(await read('docs/development.md'), /battle\.results|shop\.json|lobby\.shop-popup/);
        const refresh = await runForgeCli(['fix'], root);
        assert.deepEqual(refresh.diagnostics, []);
        assert.deepEqual((refresh.summary as any).changes, []);
        assert.deepEqual((refresh.summary as any).skipped, []);
        if (orchard) {
            const projection = await runForgeCli(['plan', 'assets/res/lobby/config/stages.json'], root);
            assert.deepEqual(projection.diagnostics, []);
            const plan = projection.summary as any;
            assert.deepEqual(plan.author, ['config-tables/crops.xlsx']);
            assert.equal(plan.table.projection, 'stages');
            assert.equal(plan.table.full_name, 'TbCrops');
            assert(plan.review.includes('forge.config.json'));
            const table = await runForgeCli(['plan', '@code/shared/contracts/cfg/schema#TbCrops'], root);
            assert.deepEqual(table.diagnostics, []);
            assert.deepEqual((table.summary as any).author, plan.author);
            assert.deepEqual((table.summary as any).views, ['battle.stage-page', 'lobby.home-page']);
            assert.deepEqual((table.summary as any).typeOnlyViews, ['lobby.shop-popup']);
            assert.deepEqual((table.summary as any).tests, plan.tests);
            assert.ok(plan.tests.includes('tests/orchard-integration.test.ts'));
            assert.deepEqual(plan.directViews, ['lobby.home-page']);
            assert.deepEqual(plan.relatedViews, ['battle.stage-page']);
        }
        const ui = await auditGameBindings(root, cfg.gameBindings, undefined, cfg.layout);
        assert.deepEqual(ui.diagnostics, []);
        assert.ok(ui.declarations.has(cfg.preview.home));
        assert.deepEqual((await auditForgeProject(root, {})).diagnostics, []);
        assert.deepEqual((await runForgeCli(['upgrade', root, '--dry-run'])).diagnostics, []);
        const version = await runForgeCli(['version'], root);
        assert.ok('frameworkVersion' in version.summary && 'lockedVersion' in version.summary);
        assert.equal(version.summary.frameworkVersion, version.summary.lockedVersion);
    }
    assert.equal(ids.size, 4);
    assert.equal(prefixes.size, 4);
});

test('starter templates isolate custom business tests, helper imports, default domain and prefix aliases', async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'forge-custom-source-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const source = join(parent, 'source');
    const seed = await runForgeCli(['create', source, '--template', 'orchard']);
    assert.deepEqual(seed.diagnostics, []);
    await cp('templates', join(source, 'templates'), { recursive: true });
    const read = async (root: string, name: string) => JSON.parse(await readFile(join(root, name), 'utf8'));
    const cfg = await read(source, 'forge.config.json');
    const tsconfig = await read(source, 'tsconfig.json');
    const map = await read(source, 'import-map.json');
    cfg.layout.defaultDomain = 'battle';
    for (const [prefix, folder] of [
        ['@code/', './assets/code/'],
        ['@custom/', './assets/code/battle/'],
        ['@kits/', './assets/forge/kits/'],
    ]) {
        map.imports[prefix] = folder;
        tsconfig.compilerOptions.paths[prefix + '*'] = [folder + '*'];
    }
    await writeFile(join(source, 'forge.config.json'), JSON.stringify(cfg));
    await writeFile(join(source, 'tsconfig.json'), JSON.stringify(tsconfig));
    await writeFile(join(source, 'import-map.json'), JSON.stringify(map));
    await writeFile(join(source, 'tests/lobby-help.test.ts'), "import './helpers/shop.ts';");
    await writeFile(join(source, 'tests/helpers/shop.ts'), "import '../../assets/code/shared/wallet/WalletLedger.ts';");
    assert.deepEqual((await auditForgeProject(source)).diagnostics, []);
    assert.equal(isFrameworkTest('lobby-help.test.ts'), false);
    for (const template of ['blank', 'puzzle']) {
        const root = join(parent, template);
        const report = await runForgeCli(['create', root, '--template', template], source);
        assert.deepEqual(report.diagnostics, []);
        assert.equal((await read(root, 'forge.config.json')).layout.defaultDomain, 'lobby');
        assert.doesNotMatch(await readFile(join(root, 'AGENTS.md'), 'utf8'), /battle|shop\.json/);
        assert.doesNotMatch(
            await readFile(join(root, '.agents/skills/forge-authoring/SKILL.md'), 'utf8'),
            /battle|shop\.json/,
        );
        const paths = (await read(root, 'tsconfig.json')).compilerOptions.paths;
        const imports = (await read(root, 'import-map.json')).imports;
        assert.deepEqual(paths['@kits/*'], ['./assets/forge/kits/*']);
        assert.equal(imports['@kits/'], './assets/forge/kits/');
        for (const prefix of ['@code/', '@custom/']) {
            assert.equal(paths[prefix + '*'], undefined);
            assert.equal(imports[prefix], undefined);
        }
        assert.equal(existsSync(join(root, 'tests/lobby-help.test.ts')), false);
        const helpers = await readdir(join(root, 'tests/helpers'));
        assert.deepEqual(helpers.map((name) => 'helpers/' + name).sort(), [...frameworkHelpers].sort());
        assert.deepEqual((await auditForgeProject(root)).diagnostics, []);
        const plan = await runForgeCli(['new', 'store', 'PlayerStore', '--dry-run'], root);
        assert.deepEqual(plan.diagnostics, []);
        assert.ok('domain' in plan.summary && plan.summary.domain === 'lobby');
    }
});

test('an upgraded test runner runs available framework tests without loading application tests', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-test-runner-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'tools/forge'), { recursive: true });
    await mkdir(join(root, 'tests'));
    await cp('tools/forge/framework-tests.mjs', join(root, 'tools/forge/framework-tests.mjs'));
    const loader = new URL('../tools/forge/register-tests.mjs', import.meta.url);
    await writeFile(join(root, 'tools/forge/register-tests.mjs'), `import '${loader.href}';`);
    await writeFile(
        join(root, 'tests/core-lifecycle.test.ts'),
        "import { test } from 'node:test'; test('framework-ready', () => {});",
    );
    await writeFile(join(root, 'tests/lobby-help.test.ts'), "throw Error('business test ran');");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const output = execFileSync(process.execPath, ['tools/forge/framework-tests.mjs'], {
        cwd: root,
        env,
        encoding: 'utf8',
        windowsHide: true,
    });
    assert.match(output, /framework-ready/);
});
