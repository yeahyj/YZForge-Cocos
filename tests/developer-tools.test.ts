import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { unlink } from 'node:fs/promises';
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

test('impact traverses exported installer context types without spreading view changes through registration', async (t) => {
    const f = await sample(t);
    assert.deepEqual((await f.generate('page', 'lobby.dashboard')).diagnostics, []);
    const contract = 'assets/code/shared/contracts/context.ts';
    await f.write(contract, 'export interface InstallContext {scope:unknown}');
    await f.write(
        entry,
        "import type { InstallContext } from '../shared/contracts/context';\n" +
            'export type SettingsContext = InstallContext & {enabled:boolean};\n' +
            (await f.read(entry)),
    );
    await f.write(
        popup,
        "import type { SettingsContext } from '../LobbyModuleEntry';\n" +
            'export type Options = SettingsContext;\n' +
            (await f.read(popup)),
    );
    await f.write(page, "import type { LobbyModuleEntry } from '../LobbyModuleEntry';\n" + (await f.read(page)));
    for (const query of [contract, contract + '#InstallContext']) {
        const result = await f.inspect('impact', query);
        assert.deepEqual(result.views, ['lobby.settings']);
        assert.deepEqual(result.tests, [testFile]);
        assert(result.affected.includes(entry));
        assert(!result.affected.includes(page));
    }
    assert.deepEqual((await f.inspect('impact', store)).views, ['lobby.settings']);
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

const apiSource = 'assets/forge/counters.ts';
async function counters(t: TestContext) {
    const f = await sample(t);
    await f.write(
        apiSource,
        '/** Keeps elapsed time. */\n' +
            'export class Clock { private count=0; tick(delta:number):number { return this.count+=delta; } }\n' +
            'export interface Save { version:number }\n' +
            'export const build = () => new Clock();\n',
    );
    await f.write(
        'assets/forge/clock-api.ts',
        "export { Local as PublicClock };\nimport { Clock as Local } from './counters';\n" +
            "export { type Save as Snapshot, build } from './counters';",
    );
    await f.write(
        'assets/forge/contracts.ts',
        (await f.read('assets/forge/contracts.ts')) +
            "\nexport interface ReadonlySignal<T>{value:T}\nexport interface ViewSessionHandle{}\nexport * from './clock-api';",
    );
    await f.write(
        'tests/tick.test.ts',
        "import { PublicClock as Timer } from '@forge/contracts';\nnew Timer().tick(5);",
    );
    await f.write('tests/build.test.ts', "import { build } from '@forge/contracts';\nbuild();");
    await f.write(
        'tests/data.test.ts',
        "import type { Snapshot } from '@forge/contracts';\nexport const data: Snapshot={version:1};",
    );
    return f;
}

test('impact and test follow checked aliases, named and star re-exports and declaration dependencies', async (t) => {
    const f = await counters(t);
    const clock = await f.inspect('impact', apiSource + '#Clock');
    assert.equal(clock.symbol, 'Clock');
    assert.deepEqual(clock.tests, ['tests/build.test.ts', 'tests/tick.test.ts']);
    assert(!clock.affected.includes('tests/data.test.ts'));
    assert.deepEqual((await f.inspect('test', 'PublicClock', '--dry-run')).tests, clock.tests);
    assert.deepEqual((await f.inspect('impact', '@forge/contracts#Snapshot')).tests, ['tests/data.test.ts']);
    assert.deepEqual((await f.inspect('impact', 'Save')).tests, ['tests/data.test.ts']);
    assert.deepEqual((await f.inspect('impact', 'counters.ts')).tests, [
        'tests/build.test.ts',
        'tests/data.test.ts',
        'tests/tick.test.ts',
    ]);
    const bad = await f.run('impact', apiSource + '#Unknown');
    assert.equal(bad.diagnostics[0]?.code, 'FORGE_SUBJECT_UNKNOWN');
    assert((bad.summary as any).choices.includes(apiSource + '#Save'));
});

test('type queries select a named export and explicit re-exports override star bindings', async (t) => {
    const f = await counters(t);
    await f.write('tests/type-query.test.ts', "export type RecordType=import('@forge/contracts').Snapshot;");
    await f.write('assets/forge/shadowed.ts', "export * from './counters'; export interface Save {id:string}");
    await f.write(
        'tests/shadow.test.ts',
        "import type { Save } from '../assets/forge/shadowed'; export const slot:Save={id:'a'};",
    );
    assert.deepEqual((await f.inspect('impact', 'counters.ts#Save')).tests, [
        'tests/data.test.ts',
        'tests/type-query.test.ts',
    ]);
    assert.deepEqual((await f.inspect('impact', 'counters.ts#Clock')).tests, [
        'tests/build.test.ts',
        'tests/tick.test.ts',
    ]);
    assert.deepEqual((await f.inspect('impact', 'shadowed.ts#Save')).tests, ['tests/shadow.test.ts']);
    assert.deepEqual((await f.inspect('impact', 'clock-api.ts#Snapshot')).tests, [
        'tests/data.test.ts',
        'tests/type-query.test.ts',
    ]);
});

test('impact treats namespace, side effect and literal dynamic imports conservatively and exposes opaque dependencies', async (t) => {
    const f = await counters(t);
    await f.write('tests/namespace.test.ts', "import * as all from '@forge/contracts';\nexport const api = all;");
    await f.write('tests/dynamic.test.ts', "export const api=()=>import('@forge/contracts');");
    await f.write('tests/init.test.ts', "import '@forge/contracts';");
    await f.write('tests/opaque.test.ts', 'export const load=(spec:string)=>import(spec);');
    const impact = await f.inspect('impact', 'Save');
    for (const file of ['namespace', 'dynamic', 'init']) assert(impact.tests.includes('tests/' + file + '.test.ts'));
    assert.deepEqual(impact.unresolved, ['tests/opaque.test.ts']);
    await f.write('assets/forge/loader.ts', 'export const load=(spec:string)=>import(spec);');
    await f.write('tests/loader.test.ts', "import { load } from '../assets/forge/loader'; export { load };");
    const opaque = await f.inspect('impact', 'Save');
    assert(opaque.tests.includes('tests/loader.test.ts'));
    assert(opaque.unresolved.includes('assets/forge/loader.ts'));
});

test('api and symbols describe real public names, signatures and examples, excluding private members', async (t) => {
    const f = await counters(t);
    const api = await f.inspect('api');
    assert(api.entries.some((item: any) => item.entry === '@forge/contracts' && item.count === 7));
    const clock = (await f.inspect('api', '@forge/contracts#PublicClock')).exports[0];
    assert.equal(clock.file, apiSource);
    assert.equal(clock.documentation, 'Keeps elapsed time.');
    assert.deepEqual(
        clock.members.map((m: any) => m.name),
        ['tick'],
    );
    assert.match(clock.members[0].signature, /delta: number\): number/);
    const list = await f.inspect('api', '@forge/contracts');
    assert.equal(list.exports.find((item: any) => item.name === 'Snapshot').typeOnly, true);
    const usages = await f.inspect('symbols', 'PublicClock');
    assert.equal(usages.symbols[0].name, 'Clock');
    assert(usages.references.some((ref: any) => ref.file === 'tests/tick.test.ts' && ref.line === 2));
    const examples = await f.inspect('examples', 'clock');
    assert(
        examples.examples.some(
            (e: any) => e.text.includes('Timer') && e.run === 'npm run forge -- test tests/tick.test.ts',
        ),
    );
    for (const command of ['api', 'symbols', 'examples']) assert.equal((await f.run(command, 'Unknown')).ok, false);
});

test('api includes public parameter properties without exposing plain parameters or hidden fields', async (t) => {
    const f = await counters(t);
    await f.write(
        apiSource,
        (await f.read(apiSource)) +
            'export class ClockConfig {private constructor(public unit:string, readonly period:number, private secret:string, protected host:unknown, transient:number){}}',
    );
    await f.write(
        'assets/forge/contracts.ts',
        (await f.read('assets/forge/contracts.ts')) + "\nexport {ClockConfig} from './counters';",
    );
    const api = await f.inspect('api', '@forge/contracts#ClockConfig');
    assert.deepEqual(api.exports[0].members, [
        { name: 'unit', kind: 'PropertyDeclaration', signature: 'string', documentation: '' },
        { name: 'period', kind: 'PropertyDeclaration', signature: 'number', readonly: true, documentation: '' },
    ]);
});

test('context and plan distinguish editable sources from prefab-generated bindings', async (t) => {
    const f = await counters(t);
    const clock = await f.inspect('context', 'PublicClock');
    assert.equal(clock.file, apiSource);
    assert(clock.landmarks.some((mark: any) => mark.text.includes('interface Save')));
    const barrel = await f.inspect('plan', '@forge/contracts#PublicClock');
    assert.equal(barrel.definition.file, apiSource);
    assert.deepEqual(barrel.author, [apiSource]);
    assert(barrel.review.includes('assets/forge/contracts.ts'));
    const view = await f.inspect('context', 'lobby.settings');
    const plan = await f.inspect('plan', binding);
    assert.deepEqual(plan.author, [view.view.prefab]);
    assert.deepEqual(plan.generated, [binding]);
    assert.match(plan.hint, /Creator/);
    assert.equal(plan.editor.required, true);
    assert.deepEqual(plan.editor.prefabs, [view.view.prefab]);
    assert.deepEqual(plan.registrations, [entry]);
    assert(plan.affected.includes(popup));
    assert.equal(plan.steps[0], 'npm run forge -- doctor --editor');
    assert(plan.steps.indexOf('npm run generate') < plan.steps.indexOf('npm run verify'));
    const change = await f.inspect('plan', 'lobby.settings');
    assert(change.author.includes(store));
    assert.equal(change.editor.required, false);
    assert(!change.author.includes(binding));
    assert(change.verify.includes('npm run verify'));
});

test('validate --changed distinguishes clean, staged, untracked, deleted and outside-graph inputs without running tests on dry run', async (t) => {
    const f = await counters(t);
    const dry = () => f.inspect('validate', '--changed', '--dry-run');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, windowsHide: true });
    const full = await f.inspect('validate', '--dry-run');
    assert.equal(full.mode, 'full');
    assert.equal((await dry()).mode, 'full');
    git('init', '-q');
    await f.write('.git/info/exclude', '*\n');
    assert.deepEqual((await dry()).steps, []);
    git('add', '-f', apiSource);
    const staged = await dry();
    assert.equal(staged.mode, 'changed');
    assert.deepEqual(staged.tests, ['tests/build.test.ts', 'tests/data.test.ts', 'tests/tick.test.ts']);
    assert.equal(staged.result, undefined);
    await f.write('.git/info/exclude', '/*\n!/tests/\n/tests/*\n!/tests/lobby-settings.test.ts\n');
    const untracked = await dry();
    assert(untracked.files.includes(testFile));
    assert(untracked.tests.includes(testFile));
    await unlink(f.path(apiSource));
    assert.match((await dry()).fallback, /Removed/);
    git('add', '-f', 'tsconfig.json');
    assert.match((await dry()).fallback, /Outside/);
});

test('incremental validation follows mutations at module initialization while excluding deferred calls', async (t) => {
    const f = await sample(t);
    const palette = 'assets/forge/palette.ts';
    await f.write(palette, "export const style='dark';");
    await f.write(
        'assets/forge/registry.ts',
        `
        import {style} from './palette';
        const data=new Map<string,string>();
        export const registered=data.set('active',style);
        export function current(){return data.get('active');}`,
    );
    await f.write(
        'assets/forge/lazy.ts',
        `
        import {style} from './palette';
        export const delayed=()=>new Map().set('active',style);
        export const neutral=()=>0;`,
    );
    const setup = "import {test} from 'node:test'; import assert from 'node:assert/strict';\n";
    await f.write(
        'tests/palette.test.ts',
        setup + "import {style} from '../assets/forge/palette'; test('type',()=>assert.equal(typeof style,'string'));",
    );
    await f.write(
        'tests/current.test.ts',
        setup +
            "import {current} from '../assets/forge/registry'; test('active style',()=>assert.equal(current(),'dark'));",
    );
    await f.write('tests/other.test.ts', "import {neutral} from '../assets/forge/lazy'; console.log(neutral());");
    const expected = ['tests/current.test.ts', 'tests/palette.test.ts'];
    assert.deepEqual((await f.inspect('impact', palette + '#style')).tests, expected);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, windowsHide: true });
    git('init', '-q');
    await f.write('.git/info/exclude', '*\n');
    git('add', '-f', palette);
    const selected = await f.inspect('validate', '--changed', '--dry-run');
    assert.equal(selected.mode, 'changed');
    assert.deepEqual(selected.tests, expected);
    const loader = new URL('../tools/forge/register-tests.mjs', import.meta.url);
    await f.write('tools/forge/register-tests.mjs', `import '${loader.href}';`);
    await f.write(palette, "export const style='light';");
    const failed = await f.run('test', palette);
    assert.equal(failed.diagnostics[0].code, 'FORGE_TEST_FAILED');
    const { counts, output } = (failed.summary as any).result;
    assert.equal(counts.pass, 1);
    assert.equal(counts.fail, 1);
    assert.match(output, /active style/);
});

test('diagnose aggregates project, environment and compiler failures and retains precise source positions', async (t) => {
    const f = await sample(t);
    await f.write('assets/forge/invalid.ts', 'const sample:number="oops";');
    const result = await f.run('diagnose');
    assert.equal(result.ok, false);
    const { groups, results } = result.summary as any;
    assert(groups.some((g: any) => g.code === 'FORGE_DOCTOR_CREATOR_TYPES'));
    const issue = groups.find((g: any) => g.code === 'TS2322');
    assert.equal(issue.locations[0].file, 'assets/forge/invalid.ts');
    assert.equal(issue.locations[0].line, 1);
    assert.deepEqual(
        results.map((s: any) => s.name),
        ['doctor', 'check', 'typecheck', 'typecheckTests'],
    );
});
