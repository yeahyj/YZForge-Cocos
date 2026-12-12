import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { encodeUuid } from '../tools/forge/asset-metadata.mjs';
import { auditForgeProject } from '../tools/forge/bundle-audit.mjs';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';

const screen = 'assets/code/lobby/Screen.ts',
    output = 'assets/code/lobby/ScreenBinding.ts',
    prefab = 'assets/res/lobby/Screen.prefab';
const config = { scripts: ['assets/code/**/*.ts'], assets: ['assets/res/**/*.prefab'] };
interface FixtureNode {
    _name: string;
    _components: { __type__: string }[];
    _children: FixtureNode[];
}
interface BindingReport {
    diagnostics: { code: string; message: string; file?: string; assetPath?: string }[];
    summary?: unknown;
}
function node(name: string, components: string[] = [], children: FixtureNode[] = []): FixtureNode {
    return { _name: name, _components: components.map((type) => ({ __type__: type })), _children: children };
}
async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'forge-view-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    async function write(path: string, text: string) {
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
    }
    async function asset(path: string, text: string) {
        const uuid = randomUUID();
        await write(path, text);
        await write(path + '.meta', JSON.stringify({ uuid }));
        return uuid;
    }
    const source =
        "import { ScreenBinding as UI } from './ScreenBinding.ts';\nconst SCREEN='test.Screen';\n@ccclass(SCREEN) export class Screen extends UI {}";
    const id = await asset(screen, source);
    const left = await asset(
        'assets/code/lobby/left/Badge.ts',
        "import { Component } from 'cc';\n@ccclass('left.Badge') export class Badge extends Component {}",
    );
    const right = await asset(
        'assets/code/lobby/right/Badge.ts',
        "import { Component } from 'cc';\n@ccclass('right.Badge') export default class Badge extends Component {}",
    );
    const special = await asset(
        'assets/code/lobby/Title.ts',
        "import {Label} from 'cc';\n@ccclass('test.Title') export class Title extends Label {}",
    );
    await write('forge.config.json', JSON.stringify({ gameBindings: config }));
    await write(
        'tsconfig.json',
        JSON.stringify({
            compilerOptions: { paths: { '@forge/runtime/cocos-bridge': ['./assets/forge/runtime/cocos-bridge.ts'] } },
        }),
    );
    await write(
        'assets/forge/runtime/cocos-bridge.ts',
        "import {Component} from 'cc'; export class ForgeView extends Component {}",
    );
    await write(
        'temp/declarations/cc.d.ts',
        'declare module "cc" { export class Component {} export class Label extends Component {} export class Button extends Component {} export namespace sp { export class Skeleton extends Component {} } }',
    );
    const panel = node(
        'Panel',
        [],
        [
            node('node_offer'),
            node('lbl_title', [encodeUuid(special)]),
            node('comp_left', [encodeUuid(left)]),
            node('comp_right', [encodeUuid(right)]),
            node('spine_actor', ['sp.Skeleton']),
            node('Caption', ['cc.Label']),
        ],
    );
    const view = {
        __type__: encodeUuid(id),
        forgeMaskHost: { __id__: 1 },
        forgeContent: { __id__: 2 },
        forgePanel: { __id__: 2 },
    };
    const rootNode = { _name: 'Screen', _components: [view], _children: [{ __id__: 2 }] };
    const records = [{ data: { __id__: 1 } }, rootNode, panel];
    const prefabId = await asset(prefab, JSON.stringify(records));
    return {
        root,
        source,
        panel,
        view,
        rootNode,
        records,
        prefabId,
        asset,
        write,
        save: () => write(prefab, JSON.stringify(records)),
        read: (p: string) => readFile(join(root, p), 'utf8'),
        bind: (...flags: string[]): Promise<BindingReport> => runForgeCli(['bind', ...flags], root),
        check: () => auditGameBindings(root, config),
    };
}

test('generates a missing sibling from Prefab UUIDs, typed prefixes and actual custom components', async (t) => {
    const f = await fixture(t);
    assert.deepEqual((await f.bind()).diagnostics, []);
    const code = await f.read(output),
        meta = await f.read(output + '.meta');
    assert.match(code, /get lblTitle\(\): Label/);
    assert.match(code, /get nodeOffer\(\): Node/);
    assert.match(code, /get spineActor\(\): sp\.Skeleton/);
    assert.match(code, /import \{ Badge \} from ["'].\/left\/Badge\.ts["']/);
    assert.match(code, /import \{ default as Badge2 \} from ["'].\/right\/Badge\.ts["']/);
    assert.doesNotMatch(code, /Caption/);
    assert.deepEqual((await f.check()).diagnostics, []);
    assert.deepEqual((await f.bind('--check')).summary, { classes: 1, fields: 5 });
    await rm(join(f.root, output));
    assert.deepEqual((await f.bind()).diagnostics, []);
    assert.equal(await f.read(output + '.meta'), meta);
    const title = f.panel._children.splice(1, 1)[0];
    f.panel._children.push(node('Details', [], [title]));
    await f.save();
    assert.ok((await f.bind('--check')).diagnostics.some((d) => d.code === 'FORGE_BINDING_STALE'));
    await f.bind();
    assert.match(await f.read(output), /Panel\/Details\/lbl_title/);
    assert.equal(await f.read(output + '.meta'), meta);
});

test('rejects two ccclass decorators on one declaration in both architecture and binding checks', async (t) => {
    const f = await fixture(t);
    await f.write(
        'import-map.json',
        JSON.stringify({ imports: { '@forge/runtime/cocos-bridge': './assets/forge/runtime/cocos-bridge.ts' } }),
    );
    assert.deepEqual((await f.bind()).diagnostics, []);
    assert.deepEqual((await auditForgeProject(f.root)).diagnostics, []);
    const original = await f.read(output);
    await f.write(
        screen,
        f.source.replace('@ccclass(', "const {ccclass: mark} = _decorator;\n@mark('Other')\n@ccclass("),
    );
    f.panel._children.push(node('node_added'));
    await f.save();
    const code = 'FORGE_MULTIPLE_CCCLASS_IN_FILE';
    assert.deepEqual(
        (await auditForgeProject(f.root)).diagnostics.map((d) => [d.code, d.file, d.line]),
        [[code, screen, 5]],
    );
    assert.ok((await f.bind()).diagnostics.some((d) => d.code === code && d.file === screen));
    assert.equal(await f.read(output), original);
});

test('reports ambiguous names, types and paths before replacing a working binding', async (t) => {
    const f = await fixture(t);
    await f.bind();
    const before = await f.read(output);
    f.panel._children.push(
        node('Second', [], [node('lbl_title', ['cc.Label'])]),
        node('btn_empty'),
        node('comp_missing'),
        node('Repeated', [], [node('node_inner')]),
        node('Repeated'),
    );
    await f.save();
    const { diagnostics } = await f.bind();
    assert.ok(
        diagnostics.some(
            (d) =>
                d.message.includes('Duplicate field lblTitle') &&
                d.message.includes('Panel/Second/lbl_title') &&
                d.message.includes('Panel/lbl_title'),
        ),
    );
    assert.ok(diagnostics.some((d) => d.message.includes('Button component, found 0')));
    assert.ok(diagnostics.some((d) => d.message.includes('exactly one attached project component')));
    assert.ok(diagnostics.some((d) => d.message.includes('ambiguous sibling')));
    assert.ok(diagnostics.every((d) => d.file === prefab && d.assetPath === prefab));
    assert.equal(await f.read(output), before);
});

test('indexes aliased view declarations and diagnoses duplicate, missing or wrong-bundle registrations and prefab roots', async (t) => {
    const f = await fixture(t);
    await f.bind();
    const layout = {
        boot: 'assets/boot',
        features: { 'assets/code/lobby': 'code-lobby', 'assets/code/battle': 'code-battle' },
        resourceBundles: { 'assets/res/lobby': 'res-lobby' },
    };
    await f.write(
        'forge.config.json',
        JSON.stringify({ gameBindings: { ...config, scripts: [...config.scripts, 'assets/boot/**/*.ts'] }, layout }),
    );
    await f.write('assets/boot/GameRoot.ts', "loadInstaller('code-lobby','test.LobbyModuleEntry');");
    await f.write(
        'assets/forge/runtime/cocos-views.ts',
        'export function definePopup(d){return d;} export function registerViews(ctx,views){}',
    );
    await f.write(
        'assets/forge/contracts.ts',
        'export function defineViewKey(id,layer){return {id,layer};} export function defineAssetKey(id,bundle,path,type){return {id,bundle,path,type};}',
    );
    const definition =
        f.source +
        `
        import {definePopup as declare} from '../../forge/runtime/cocos-views';
        import {defineViewKey,defineAssetKey} from '../../forge/contracts';
        export const Popup=declare({key:defineViewKey('lobby.sample','popup'),component:Screen,prefab:defineAssetKey('sample','res-lobby','Screen','Prefab')});
    `;
    const app = 'assets/code/lobby/LobbyModuleEntry.ts';
    await f.write(screen, definition);
    await f.write('assets/code/lobby/Views.ts', "export {Popup as Sample} from './Screen';");
    const boot = (list: string, name = 'LobbyModuleEntry') =>
        `import {Sample as Local} from './Views'; import {registerViews as register} from '../../forge/runtime/cocos-views';
        @ccclass('test.${name}') export class ${name} { install(ctx) { register(ctx,[${list}]); } }`;
    await f.asset(app, boot('Local'));
    const explain = (): Promise<{
        diagnostics: { code: string; line?: number }[];
        summary: { view?: { entry: string } };
    }> => runForgeCli(['explain', 'lobby.sample'], f.root);
    const report = await explain();
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.summary.view?.entry, app);
    await f.write('assets/boot/GameRoot.ts', "loadInstaller('code-lobby','test.MisspelledEntry');");
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.write('assets/boot/GameRoot.ts', "loadInstaller('code-lobby','test.LobbyModuleEntry');");
    await f.write(screen, definition.replace('extends UI {}', 'extends UI { onBind = async () => {}; }'));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_BIND_ASYNC'));
    await f.write(screen, definition + '\nclass Other { async onBind(){} }');
    assert.deepEqual((await explain()).diagnostics, []);
    await f.write(screen, definition);
    await f.write(app, boot('Local,Local'));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION' && d.line));
    await f.write(app, boot(''));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.write(app, boot('Local').replace('install(ctx)', 'install(ctx) {} unused(ctx)'));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.write(app, boot('Local').replace('register(ctx,[Local]);', 'if (false) register(ctx,[Local]);'));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.write(app, boot(''));
    await f.asset('assets/code/lobby/UnusedModuleEntry.ts', boot('Local', 'UnusedModuleEntry'));
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.asset(
        'assets/code/battle/BattleModuleEntry.ts',
        boot('Local', 'BattleModuleEntry').replace('./Views', '../lobby/Views'),
    );
    assert.ok((await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_REGISTRATION'));
    await f.write(
        screen,
        definition
            .replace("'res-lobby','Screen'", "'res-lobby','Other'")
            .replace('extends UI {}', 'extends UI { async onBind(){} }'),
    );
    const codes = (await explain()).diagnostics.map((d) => d.code);
    assert.ok(codes.includes('FORGE_PREFAB_VIEW_ROOT'));
    assert.ok(codes.includes('FORGE_VIEW_BIND_ASYNC'));
    for (const statement of ['return Promise.resolve()', 'if (Math.random()) return Promise.resolve()']) {
        await f.write(screen, definition.replace('extends UI {}', `extends UI { onBind(){ ${statement} } }`));
        assert.ok(
            (await explain()).diagnostics.some((d) => d.code === 'FORGE_VIEW_BIND_ASYNC'),
            statement,
        );
    }
});

test('diagnoses dangling optional references and duplicate script UUIDs without changing the binding', async (t) => {
    const f = await fixture(t);
    await f.bind();
    const original = await f.read(output);
    f.view.forgeContent = { __id__: 900 };
    await f.save();
    assert.ok(
        (await f.bind()).diagnostics.some(
            (d) => d.code === 'FORGE_PREFAB_ROLE_INVALID' && d.message.includes('forgeContent'),
        ),
    );
    await f.write('assets/code/lobby/left/Badge.ts.meta', await f.read('assets/code/lobby/right/Badge.ts.meta'));
    assert.ok(
        (await f.bind()).diagnostics.some(
            (d) => d.code === 'FORGE_BINDING_SCRIPT_META' && d.message.includes('Duplicate script UUID'),
        ),
    );
    assert.equal(await f.read(output), original);
});

test('bootstraps from ForgeView, validates the base connection and preserves authored targets', async (t) => {
    const f = await fixture(t);
    await f.write(
        screen,
        "import {ForgeView} from '@forge/runtime/cocos-bridge';\n@ccclass('test.Screen') export class Screen extends ForgeView {}",
    );
    assert.deepEqual((await f.bind()).diagnostics, []);
    assert.ok((await f.check()).diagnostics.some((d) => d.code === 'FORGE_BINDING_NOT_CONNECTED'));
    await f.write(output, '// user-authored module\n');
    assert.ok((await f.bind()).diagnostics.some((d) => d.code === 'FORGE_BINDING_TARGET_CONFLICT'));
    assert.equal(await f.read(output), '// user-authored module\n');
});

test('rejects orphaned bindings, absent Prefab roots and retired CLI arguments', async (t) => {
    const f = await fixture(t);
    await f.bind();
    for (const flags of [['--prefab', prefab], ['--out', output], ['unexpected'], ['--check', 'false']])
        assert.equal((await f.bind(...flags)).diagnostics[0].code, 'FORGE_CLI_ARGS');
    f.rootNode._components.length = 0;
    f.panel._components.push(f.view);
    await f.save();
    const issues = (await f.bind('--check')).diagnostics;
    assert.ok(issues.some((d) => d.code === 'FORGE_PREFAB_VIEW_ROOT' && d.assetPath === prefab));
    assert.ok(issues.some((d) => d.code === 'FORGE_BINDING_ORPHAN' && d.file === output));
});

test('validates variants against their base binding and isolates a nested view’s children', async (t) => {
    const f = await fixture(t);
    await f.bind();
    const outer = 'assets/code/lobby/Outer.ts';
    const uuid = await f.asset(
        outer,
        "import {ForgeView} from '@forge/runtime/cocos-bridge';\n@ccclass('test.Outer') export class Outer extends ForgeView {}",
    );
    const nested = { _prefab: { asset: { __uuid__: f.prefabId }, instance: { fileId: 'instance' } } };
    const outerRecords = [
        { data: { __id__: 1 } },
        {
            _name: 'Outer',
            _children: [{ __id__: 2 }, nested],
            _components: [{ ...f.view, __type__: encodeUuid(uuid) }],
        },
        node('Panel', [], [node('lbl_title', ['cc.Label'])]),
    ];
    await f.asset('assets/res/lobby/Outer.prefab', JSON.stringify(outerRecords));
    await f.asset('assets/res/lobby/Variant.prefab', JSON.stringify([{ data: { __id__: 1 } }, nested]));
    assert.deepEqual((await f.bind()).diagnostics, []);
    const code = await f.read('assets/code/lobby/OuterBinding.ts');
    assert.match(code, /get lblTitle/);
    assert.doesNotMatch(code, /compLeft|spineActor/);
    const other = structuredClone(f.records);
    const otherPanel = other[2] as FixtureNode;
    otherPanel._children[0]._name = 'node_other';
    await f.asset('assets/res/lobby/ZAlternate.prefab', JSON.stringify(other));
    assert.ok(
        (await f.bind()).diagnostics.some(
            (d) => d.code === 'FORGE_PREFAB_BINDING_MISMATCH' && d.message.includes('nodeOffer'),
        ),
    );
});
