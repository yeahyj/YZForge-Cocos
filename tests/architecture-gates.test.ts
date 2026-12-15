import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateBundleAssetKeys } from '../tools/forge/asset-keys.mjs';
import { auditForgeProject } from '../tools/forge/bundle-audit.mjs';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
import { auditSourceLimits } from '../tools/forge/source-limits.mjs';
import { createCliReport } from '../tools/forge/diagnostics.mjs';

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'forge-architecture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const write = async (path: string, contents: string | object) => {
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    };
    const issues = async (): Promise<{ code: string; file?: string; line?: number; message: string }[]> =>
        (await auditForgeProject(root)).diagnostics;
    await write('import-map.json', { imports: {} });
    return { root, write, issues };
}

test('reports invalid TypeScript config and invalid or mismatched alias prefixes once with file locations', async (t) => {
    const { write, issues } = await fixture(t);
    assert.deepEqual(
        (await issues()).map((d) => d.code),
        ['FORGE_TSCONFIG_MISSING'],
    );
    await write('tsconfig.json', '{ "compilerOptions": {');
    const invalid = await issues();
    assert.equal(invalid[0].code, 'FORGE_TSCONFIG_INVALID');
    assert.equal(invalid[0].line, 1);
    await write('tsconfig.json', { compilerOptions: { paths: { '@code/*': ['./assets/code/*'] } } });
    await write('import-map.json', { imports: { '@code/': './assets/missing/' } });
    assert.deepEqual(
        (await issues()).map((d) => d.code),
        ['FORGE_ALIAS_MISMATCH', 'FORGE_ALIAS_TARGET_INVALID'],
    );
    await write('tsconfig.json', { compilerOptions: { paths: { '@code/*': [] } } });
    assert.equal((await issues())[0].file, 'import-map.json');
    await write('tsconfig.json', { compilerOptions: { paths: { '@code/*': ['./assets/code/*'] } } });
    await write('import-map.json', { imports: { '@code/': './assets/code/' } });
    await write('assets/code/lobby/Item.ts', 'export interface Item {}');
    await write(
        'assets/code/lobby/Caller.ts',
        [
            'import type { Item } from "@code/lobby/Item";',
            'import "@code/lobby/Item.ts";',
            'import "@code/lobby/Item.js";',
            'import "./Item";',
            'export * from "./Item";',
            'import type { Item as Local } from "./Item";',
            'const lazy = () => import("./Item");',
            'export * from "./Item.ts";',
        ].join('\n'),
    );
    assert.deepEqual(
        (await issues()).map((d) => [d.code, d.line]),
        [
            ['FORGE_IMPORT_MAP_EXTENSION_REQUIRED', 3],
            ['FORGE_RELATIVE_EXTENSION_REQUIRED', 4],
            ['FORGE_RELATIVE_EXTENSION_REQUIRED', 5],
            ['FORGE_RELATIVE_EXTENSION_REQUIRED', 7],
        ],
    );
});

test('gates resolved aliases, type-only import equals, eager cycles, decorators and physical bundles', async (t) => {
    const { write, issues } = await fixture(t);
    const target = './assets/code/battle/Private.ts';
    await write('tsconfig.json', {
        compilerOptions: { moduleResolution: 'bundler', paths: { '@code/lobby/private': [target] } },
    });
    await write('import-map.json', { imports: { '@code/lobby/private': target } });
    await write('assets/code/battle/Private.ts', 'export const answer = 1;');
    await write(
        'assets/code/lobby/Caller.ts',
        [
            'import type Hidden = require("@code/lobby/private");',
            'import {answer} from "@code/lobby/private";',
            'const {ccclass: mark} = _decorator;',
            '@mark("One") export class One {}',
            '@_decorator.ccclass("Two") export class Two {}',
        ].join('\n'),
    );
    await write('assets/code/lobby/ExampleViewModel.ts', 'import "./Layer.ts";');
    await write('assets/code/lobby/Layer.ts', 'import "./ExampleViewModel.ts"; import type { Node } from "cc";');
    await write('assets/code/lobby/Typed.ts', 'import type { One } from "./Caller.ts";');
    await write('assets/boot/Game.ts', 'import type Hidden = require("@code/lobby/private");');
    await write('assets/res/lobby/detail/content.json', {});
    await write('assets/res/lobby/detail.meta', { userData: { isBundle: true } });
    const found = await issues();
    const select = (code: string) => found.filter((d) => d.code === code);
    assert.deepEqual(
        select('FORGE_CROSS_BUNDLE_IMPORT').map((d) => d.line),
        [1, 2],
    );
    assert.equal(select('FORGE_MULTIPLE_CCCLASS_IN_FILE').length, 1);
    assert.match(select('FORGE_VIEWMODEL_UI_DEPENDENCY')[0].message, /ExampleViewModel.ts -> .\/Layer\.ts -> cc/);
    assert.equal(select('FORGE_EAGER_IMPORT_CYCLE').length, 1);
    assert.equal(select('FORGE_MICRO_BUNDLE_FORBIDDEN')[0].file, 'assets/res/lobby/detail.meta');
    assert.equal(select('FORGE_BOOT_IMPORTS_FEATURE_BUNDLE').length, 0);
    assert.equal(found.length, 6);
});

test('matches resolved source casing on insensitive filesystems for sibling and transitive boot imports', async (t) => {
    const { root, write, issues } = await fixture(t);
    await write('assets/code/battle/Private.ts', 'export interface Hidden {} export const item = 1;');
    if (!existsSync(join(root, 'assets/code/Battle/private.ts'))) return t.skip('Case-sensitive filesystem');
    await write('tsconfig.json', { compilerOptions: { moduleResolution: 'bundler' } });
    await write('assets/code/lobby/Caller.ts', "import type { Hidden } from '../Battle/private.ts';");
    await write('assets/code/Barrel.ts', "export { item } from './BATTLE/Private.ts';");
    await write('assets/boot/Boot.ts', "import '../CODE/barrel.ts';");
    assert.deepEqual((await issues()).map((d) => [d.code, d.file]).sort(), [
        ['FORGE_BOOT_IMPORTS_FEATURE_BUNDLE', 'assets/boot/Boot.ts'],
        ['FORGE_CROSS_BUNDLE_IMPORT', 'assets/code/lobby/Caller.ts'],
    ]);
});

test('traces boot and shared value imports through barrels, skipping type-only and dynamic edges', async (t) => {
    const { write, issues } = await fixture(t);
    const alias = './assets/code/index.ts';
    await write('tsconfig.json', { compilerOptions: { moduleResolution: 'bundler', paths: { '@entry': [alias] } } });
    await write('import-map.json', { imports: { '@entry': alias } });
    await write('assets/code/battle/Entry.ts', 'export class Entry {}');
    await write('assets/code/reexport.ts', 'export { Entry } from "./battle/Entry.ts";');
    await write('assets/code/index.ts', 'export * from "./reexport.ts";');
    await write('assets/code/types.ts', 'export type { Entry } from "./reexport.ts";');
    await write('assets/code/lazy.ts', 'export const load = () => import("./reexport.ts");');
    await write(
        'assets/boot/Game.ts',
        [
            'import type { Entry } from "@entry";',
            'import "../code/types.ts";',
            'import "../code/lazy.ts";',
            'import "../code/index.ts";',
            'const load = () => import("@entry");',
        ].join('\n'),
    );
    await write(
        'assets/code/shared/Public.ts',
        [
            'export type { Entry } from "@entry";',
            'export { Entry as Impl } from "@entry";',
            'const entry = require("../index.ts");',
        ].join('\n'),
    );
    const result = await issues();
    assert.deepEqual(result.map((d) => [d.code, d.file, d.line]).sort(), [
        ['FORGE_BOOT_IMPORTS_FEATURE_BUNDLE', 'assets/boot/Game.ts', 4],
        ['FORGE_CONTRACT_VALUE_IMPORT', 'assets/code/shared/Public.ts', 2],
        ['FORGE_CONTRACT_VALUE_IMPORT', 'assets/code/shared/Public.ts', 3],
    ]);
    for (const issue of result) assert.match(issue.message, /reexport.*battle\/Entry/);
    await write('assets/code/reexport.ts', 'import "./index.ts"; export { Entry } from "./battle/Entry.ts";');
    const cycle = await issues();
    assert.equal(cycle.filter((d) => d.code === 'FORGE_EAGER_IMPORT_CYCLE').length, 1);
    assert.deepEqual(
        cycle.filter((d) => d.code !== 'FORGE_EAGER_IMPORT_CYCLE'),
        result,
    );
});

test('follows Cocos decorator aliases and ignores unrelated members named ccclass', async (t) => {
    const { write, issues } = await fixture(t);
    await write('tsconfig.json', {});
    await write(
        'assets/boot/Game.ts',
        [
            'import { _decorator as engine } from "cc";',
            'const { ccclass } = engine;',
            'const mark = ccclass, other = engine["ccclass"];',
            'const { ["ccclass"]: named } = engine;',
            '@mark("A") class A {}',
            '@other("B") class B {}',
            '@named("C") class C {}',
            '@(engine.ccclass)("D") class D {}',
            '@(engine["ccclass"])("E") class E {}',
            '@unrelated.ccclass("Other") class Other {}',
            'const { ccclass: ignored } = unrelated;',
            '@ignored("NonEngine") class NonEngine {}',
        ].join('\n'),
    );
    const result = await issues();
    assert.deepEqual(
        result.map((d) => [d.code, d.line]),
        [['FORGE_MULTIPLE_CCCLASS_IN_FILE', 6]],
    );
    assert.match(result[0].message, /found 5/);
    await write(
        'assets/boot/Game.ts',
        'function ccclass() {} const mark = ccclass; @mark() class A {} @ccclass() class B {}',
    );
    assert.deepEqual(await issues(), []);
});

test('only generated Luban schema is exempt from the 500 line gate, including tools and release hooks', async (t) => {
    const { root, write } = await fixture(t);
    const codeOut = 'assets/code/shared/contracts/cfg';
    await write('forge.config.json', { luban: { codeOut } });
    const long = '// comment\n'.repeat(501);
    await write(codeOut + '/schema.ts', long);
    await write(codeOut + '/Other.ts', long);
    await write('extensions/forge-release/hooks.cjs', long);
    const diagnostics = await auditSourceLimits(root);
    assert.equal(createCliReport('check', diagnostics).ok, false);
    assert.deepEqual(diagnostics.map((d) => d.file).sort(), [
        codeOut + '/Other.ts',
        'extensions/forge-release/hooks.cjs',
    ]);
});

test('checks computed and destructured Cocos methods without flagging shadowed Array.find calls', async (t) => {
    const { root, write } = await fixture(t);
    await write(
        'Lookup.ts',
        [
            'import * as engine from "cc";',
            'engine["find"]("Canvas");',
            'const { find: search } = engine;',
            'node?.["getChildByName"]("Title");',
            'const { getChildByPath: get } = node;',
            'const read = this.resolveBoundNode;',
            'function local(engine: number[]) { return engine.find(n => n); }',
            '[1, 2]["find"](n => n);',
        ].join('\n'),
    );
    const result = await auditGameBindings(root, { scripts: ['*.ts'], assets: ['*.prefab'] });
    assert.deepEqual(
        result.diagnostics
            .filter((d: { code: string }) => d.code === 'FORGE_BINDING_UNTYPED')
            .map((d: { line: number }) => d.line),
        [2, 3, 4, 5, 6],
    );
});

test('asset registry names support CJK and digits, and collisions fail before generating TypeScript', async (t) => {
    const { root, write } = await fixture(t);
    const bundle = join(root, 'bundle');
    const meta = (name: string, uuid: string) => write('bundle/' + name + '.json.meta', { importer: 'json', uuid });
    await meta('道具-图鉴', 'a');
    await meta('123', 'b');
    const compile = (name?: string) => generateBundleAssetKeys(bundle, 'res-lobby', name);
    assert.deepEqual((await compile()).entries.map((e) => e.propKey).sort(), ['_123', '道具图鉴']);
    for (const name of ['class', 'defineAssetKey', 'Object', 'Test-Assets'])
        await assert.rejects(compile(name), { code: 'FORGE_ASSET_KEY_IDENTIFIER' });
    await meta('shop-gold', 'c');
    await meta('shop_gold', 'd');
    await assert.rejects(compile(), { code: 'FORGE_ASSET_KEY_COLLISION', message: /shop.gold\.json.*shop.gold\.json/ });
    await meta('duplicate', 'a');
    await assert.rejects(compile(), { code: 'FORGE_ASSET_UUID_DUPLICATE' });
});
