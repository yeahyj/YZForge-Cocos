import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { fixture, entry } from './helpers/feature-fixture';

const page = 'assets/code/lobby/dashboard/LobbyDashboardPage.ts';
const popup = 'assets/code/lobby/settings/LobbySettingsPopup.ts';
const binding = popup.replace('.ts', 'Binding.ts');
const store = 'assets/code/lobby/settings/LobbySettingsStore.ts';
const testFile = 'tests/lobby-settings.test.ts';

async function sample(t: TestContext) {
    const f = await fixture(t);
    assert.deepEqual((await f.generate('popup', 'lobby.settings')).diagnostics, []);
    const run = (...args: string[]) => runForgeCli(args, f.root);
    const inspect = async (...args: string[]) => {
        const result = await run(...args);
        assert.deepEqual(result.diagnostics, []);
        return result.summary as Record<string, any>;
    };
    return { ...f, run, inspect };
}

test('doctor reports missing Creator types, script size and optional editor readiness without writing assets', async (t) => {
    const f = await fixture(t);
    await f.write('assets/code/lobby/custom-schema.ts', '// row\n'.repeat(402));
    const doctor = await runForgeCli(['doctor'], f.root);
    const report = doctor.summary as {
        checks: { name: string; ok: boolean }[];
        nearLimit: { file: string; lines: number }[];
    };
    assert(report.checks.some((item) => item.name === 'ALIASES' && item.ok));
    assert(report.checks.every((item) => item.name !== 'EDITOR'));
    assert(doctor.diagnostics.some((issue: { code: string }) => issue.code === 'FORGE_DOCTOR_CREATOR_TYPES'));
    assert.deepEqual(report.nearLimit, [{ file: 'assets/code/lobby/custom-schema.ts', lines: 402 }]);
    // The fixture contains no editor configuration. This cannot connect to a running editor.
    const missing = await runForgeCli(['doctor', '--editor'], f.root);
    assert(missing.diagnostics.some((issue: { code: string }) => issue.code === 'FORGE_DOCTOR_EDITOR'));
    assert.equal(f.exists('funplay-cocos-mcp.config.json'), false);
});

test('impact follows aliases, imports, prefab, binding and declared tests without walking sibling entry cycles', async (t) => {
    const f = await sample(t);
    assert.deepEqual((await f.generate('page', 'lobby.dashboard')).diagnostics, []);
    for (const file of [popup, page])
        await f.write(file, "import type { LobbyModuleEntry } from '../LobbyModuleEntry';\n" + (await f.read(file)));
    const config = JSON.parse(await f.read('tsconfig.json'));
    const map = JSON.parse(await f.read('import-map.json'));
    map.imports['@slice/'] = './assets/code/lobby/settings/';
    config.compilerOptions.paths['@slice/*'] = ['./assets/code/lobby/settings/*'];
    await f.write('tsconfig.json', JSON.stringify(config));
    await f.write('import-map.json', JSON.stringify(map));
    await f.write('tests/extra.test.ts', "export const lazy = () => import('@slice/LobbySettingsStore');");
    const impact = await f.inspect('impact', f.path(store));
    assert.equal(impact.file, store);
    assert.deepEqual(impact.views, ['lobby.settings']);
    assert.deepEqual(impact.tests, ['tests/extra.test.ts', testFile]);
    assert(impact.direct.includes('tests/extra.test.ts'));
    assert(impact.affected.includes(entry));
    assert(!impact.affected.includes(page));
    const alias = await f.inspect('impact', '@slice/LobbySettingsStore');
    assert.equal(alias.file, store);
    const check = await f.inspect('impact', 'extra.test.ts');
    assert.deepEqual(check.imports, [{ line: 1, file: store, typeOnly: false, dynamic: true }]);
    for (const query of [binding, 'LobbySettingsPopup.prefab', 'lobby.settings']) {
        const report = await f.inspect('impact', query);
        assert.deepEqual(report.views, ['lobby.settings']);
        assert.deepEqual(report.tests, [testFile]);
        assert(!report.direct.includes(report.file));
    }
    const owner = await f.inspect('impact', entry);
    assert.deepEqual(owner.views, ['lobby.dashboard', 'lobby.settings']);
    assert.deepEqual(owner.tests, ['tests/lobby-dashboard.test.ts', testFile]);
});

test('explain --context reports actual definitions, sibling binding, contract and local dependencies', async (t) => {
    const f = await sample(t);
    await f.write(popup, '// onBind and prepare in this comment are not landmarks.\n' + (await f.read(popup)));
    const context = await f.inspect('explain', 'lobby.settings', '--context');
    assert.equal(context.view.entry, entry);
    assert.deepEqual(context.generated, [binding]);
    assert.deepEqual(context.tests, [testFile]);
    assert(context.business.includes(store));
    assert(context.business.includes('assets/code/shared/contracts/lobby-settings.ts'));
    assert(context.landmarks.some((mark: { text: string }) => mark.text.includes('onBind(')));
    assert(
        context.landmarks.every(
            (mark: { text: string }) => !mark.text.startsWith('import') && !mark.text.startsWith('//'),
        ),
    );
    assert(context.verify.includes('npm run forge -- test lobby.settings'));
});

test('test --dry-run does not launch the test runner; execution propagates real TAP results and failures', async (t) => {
    const f = await sample(t);
    const dry = await f.inspect('test', 'LobbySettingsStore', '--dry-run');
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.tests, [testFile]);
    assert.equal(dry.result, undefined);
    const loader = new URL('../tools/forge/register-tests.mjs', import.meta.url);
    await f.write('tools/forge/register-tests.mjs', `import '${loader.href}';`);
    const executed = await f.inspect('test', 'lobby.settings');
    assert.equal(executed.result.code, 0);
    assert.equal(executed.result.counts.pass, 1);
    await f.write(
        testFile,
        "import { test } from 'node:test'; test('intentional',()=>{throw Error('fixture-error')});",
    );
    const failed = await f.run('test', 'lobby.settings');
    assert.equal(failed.diagnostics[0].code, 'FORGE_TEST_FAILED');
    const result = (failed.summary as any).result;
    assert.equal(result.counts.fail, 1);
    assert.match(result.output, /fixture-error/);
});

test('test requires a passing test even when Node exits successfully with skipped or TODO tests', async (t) => {
    const f = await sample(t);
    const loader = new URL('../tools/forge/register-tests.mjs', import.meta.url);
    await f.write('tools/forge/register-tests.mjs', `import '${loader.href}';`);
    const skipped = "import { test } from 'node:test'; test.skip('disabled', () => {}); test.todo('later');";
    await f.write(testFile, skipped);
    const result = await f.run('test', 'lobby.settings');
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'FORGE_TEST_NOT_RUN');
    const run = (result.summary as any).result;
    assert.equal(run.code, 0);
    assert.equal(run.counts.pass, 0);
    assert.equal(run.counts.skipped, 1);
    assert.equal(run.counts.todo, 1);
    assert.match(run.output, /disabled/);
    await f.write(testFile, skipped + " test('real', () => {});");
    const mixed = await f.inspect('test', 'lobby.settings');
    assert.equal(mixed.result.counts.pass, 1);
});

test('developer tools reject ambiguous matches, unassociated tests, bad flags and unsupported targets', async (t) => {
    const f = await sample(t);
    await f.write('assets/code/lobby/Empty.ts', 'export class Empty {}');
    await f.write('assets/code/battle/Empty.ts', 'export class Empty {}');
    const ambiguous = await f.run('impact', 'Empty');
    assert.equal(ambiguous.diagnostics[0].code, 'FORGE_SUBJECT_UNKNOWN');
    assert((ambiguous.summary as any).choices.includes('assets/code/battle/Empty.ts'));
    const noTests = await f.run('test', 'assets/code/battle/Empty.ts');
    assert.equal(noTests.diagnostics[0].code, 'FORGE_TEST_NONE');
    const unknown = await f.run('explain', 'lobby.unknown', '--context');
    assert.equal(unknown.diagnostics[0].code, 'FORGE_SUBJECT_UNKNOWN');
    for (const args of [
        ['test', 'Empty', '--write'],
        ['impact', 'Empty', 'extra'],
        ['doctor', 'x'],
        ['explain', '--context'],
        ['inspect', '--url='],
        ['replay', 'scenario.json', '--screenshots='],
    ]) {
        const result = await f.run(...args);
        assert.equal(result.diagnostics[0]?.code, 'FORGE_CLI_ARGS', args.join(' '));
    }
});
