import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { defineAssetKey, type AssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { parseLubanTable, Scope } from '@forge/core';
import { AssetCache } from '../assets/forge/runtime/asset-cache';
import { acquireLubanTable } from '../assets/forge/runtime/luban-loader';
import { resolveDotnet8 } from '../tools/forge/luban.mjs';
import { createRequire } from 'node:module';
const XlsxPopulate = createRequire(import.meta.url)('xlsx-populate') as typeof import('./helpers/workbook');
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
import { tableCommand } from '../tools/forge/table.mjs';
import { runForgeCli } from '../tools/forge/cli.mjs';

test('Forge CLI validates subcommand options before writing any output', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-cli-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'registry.ts');
    await mkdir(join(root, 'bundle'));
    await writeFile(output, 'already here');
    const flags = ['--bundleDir=bundle', '--bundle', 'res-test', '--out=registry.ts'];
    for (const value of ['', 'abc', '-1', '2.5']) {
        const result = await runForgeCli(['bundle-report', '--mainMaxBytes=' + value], root);
        assert.equal(result.diagnostics[0].code, 'FORGE_CLI_ARGS');
        assert.match(result.diagnostics[0].message, /--mainMaxBytes/);
    }
    assert.equal((await runForgeCli(['audit', '--channel=wechta'], root)).diagnostics[0].code, 'FORGE_CLI_ARGS');
    for (const invalid of [
        ['--check'],
        ['--stdout=false'],
        ['--stdout', 'false'],
        ['--out'],
        ['--out='],
        ['--bundelDir=bundle'],
    ]) {
        const result = await runForgeCli(['asset-keys', ...flags, ...invalid], root);
        assert.equal(result.command, 'asset-keys');
        assert.equal(result.diagnostics[0].code, 'FORGE_CLI_ARGS');
        assert.equal(await readFile(output, 'utf8'), 'already here');
    }
    const result = await runForgeCli(['--const=TestAssets', 'asset-keys', ...flags, '--stdout'], root);
    assert.equal(result.ok, true);
    const generated = await readFile(output, 'utf8');
    assert.match(generated, /export const TestAssets/);
    assert.ok('source' in result.summary);
    assert.equal(result.summary.source, generated);
});

test('validates keyed Excel edits with the data and Luban definitions in separate directories', async (t) => {
    const root = process.cwd();
    const project = JSON.parse(await readFile(join(root, 'forge.config.json'), 'utf8'));
    const temp = join(root, 'temp');
    await mkdir(temp, { recursive: true });
    const work = await mkdtemp(join(temp, 'forge-table-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    const conf = resolve(root, project.luban.conf);
    const { dataDir } = JSON.parse(await readFile(conf, 'utf8'));
    const tables = resolve(dirname(conf), dataDir);
    const config = { ...project.luban, conf: join(work, relative(root, conf)) };
    const fixtureTables = join(work, relative(root, tables));
    await cp(dirname(conf), dirname(config.conf), { recursive: true });
    await cp(tables, fixtureTables, { recursive: true });
    const read = { name: 'TbShopItems', key: '1002' };
    const query = await tableCommand(root, config, read);
    assert.deepEqual(query.diagnostics, []);
    assert.ok(query.summary.file);
    const source = resolve(root, query.summary.file);
    assert.ok(source.startsWith(fixtureTables + sep));
    const fixture = await XlsxPopulate.fromFileAsync(source);
    const sheetName = '商品配置测试';
    fixture.sheet(0).name(sheetName);
    await fixture.toFileAsync(source);
    const original = await readFile(source);
    const edit = { ...read, set: 'sort', value: '25' };
    const preview = await tableCommand(root, config, edit);
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(preview.summary.sheet, sheetName);
    assert.deepEqual(preview.summary.change, { field: 'sort', before: 20, after: 25 });
    assert.deepEqual(await readFile(source), original);
    const invalid = await tableCommand(root, config, { ...edit, value: 'invalid', write: true });
    assert.equal(invalid.diagnostics[0].code, 'FORGE_LUBAN_ERROR');
    assert.equal(invalid.diagnostics[0].file, relative(root, source).replaceAll('\\', '/'));
    assert.ok(invalid.diagnostics[0].hint?.includes(sheetName));
    assert.match(invalid.diagnostics[0].hint ?? '', /H6/);
    assert.deepEqual(await readFile(source), original);
    const otherRow = { name: read.name, key: '1001' };
    const beforeOther = (await tableCommand(root, config, otherRow)).summary.row;
    assert.equal((await tableCommand(root, config, { ...edit, write: true })).summary.written, true);
    assert.equal((await tableCommand(root, config, read)).summary.row?.sort, 25);
    assert.deepEqual((await tableCommand(root, config, otherRow)).summary.row, beforeOther);
    const book = await XlsxPopulate.fromFileAsync(source);
    book.sheet(0).cell('H5').formula('5+5');
    await book.toFileAsync(source);
    const withFormula = await readFile(source);
    const formulaEdit = await tableCommand(root, config, { ...edit, value: '26', write: true });
    assert.match(formulaEdit.diagnostics[0].message, /formula at H5/);
    assert.deepEqual(await readFile(source), withFormula);
});

test('the binding gate detects Cocos find imports and allows Array.find', async (t) => {
    const work = await mkdtemp(join(tmpdir(), 'forge-bind-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    await writeFile(
        join(work, 'Lookup.ts'),
        [
            'import { find as lookup } from "cc";',
            'import * as engine from "cc";',
            'lookup("Canvas");',
            'engine.find("Canvas");',
            '[1, 2].find(n => n > 1);',
        ].join('\n'),
    );
    const result = await auditGameBindings(work, { scripts: ['*.ts'], assets: ['*.prefab'] });
    assert.deepEqual(
        result.diagnostics
            .filter((d: { code: string }) => d.code === 'FORGE_BINDING_UNTYPED')
            .map((d: { line: number }) => d.line),
        [1, 4],
    );
});

test('strictly exports a real Luban singleton and acquires its generated table from a resource bundle', async (t) => {
    const root = process.cwd(),
        work = await mkdtemp(join(tmpdir(), 'forge-luban-one-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    const config = join(work, 'project-settings/luban');
    await cp(join(root, 'project-settings/luban'), config, { recursive: true });
    await cp(join(root, 'config-tables'), join(work, 'config-tables'), { recursive: true });
    const registry = join(config, '__tables__.xlsx'),
        workbook = await XlsxPopulate.fromFileAsync(registry);
    const sheet = workbook.sheet(0);
    assert.equal(sheet.cell('B5').value(), 'TbCrops');
    sheet.cell('F5').value(null);
    sheet.cell('G5').value('one');
    await workbook.toFileAsync(registry);
    const cropsPath = join(work, 'config-tables/crops.xlsx');
    const cropsBook = await XlsxPopulate.fromFileAsync(cropsPath);
    const cropsSheet = cropsBook.sheet(0);
    for (const row of [6, 7]) {
        for (const col of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']) {
            cropsSheet.cell(col + row).value(null);
        }
    }
    await cropsBook.toFileAsync(cropsPath);
    const binary = await resolveDotnet8(root);
    assert.ok(binary);
    const project = JSON.parse(await readFile(join(root, 'forge.config.json'), 'utf8'));
    const dll = resolve(root, process.env.LUBAN_DLL ?? project.luban.dll ?? 'tools/luban/bin/Luban.dll');
    await promisify(execFile)(binary, [
        dll,
        '-t',
        'client',
        '-c',
        'typescript-json',
        '-d',
        'json',
        '--strict',
        '--conf',
        join(config, 'luban.conf'),
        '-x',
        'outputCodeDir=' + join(work, 'code'),
        '-x',
        'outputDataDir=' + join(work, 'data'),
    ]);
    const schema = await import(pathToFileURL(join(work, 'code/schema.ts')).href);
    const tableType: new (data: unknown[]) => { getData(): { id: number } } = schema.TbCrops;
    const raw = JSON.parse(await readFile(join(work, 'data/crops.json'), 'utf8'));
    assert.equal(parseLubanTable(tableType, raw).getData().id, 101);
    const owner = new Scope('bundle');
    let released = 0;
    const assets = new AssetCache(
        {
            async load<K extends AssetKind>(key: AssetKey<K>) {
                assert.equal(key.type, 'JsonAsset');
                return { asset: { json: raw } as AssetTypeMap[K] };
            },
            release() {
                released++;
            },
        },
        { maxLruBytes: 0 },
    );
    const key = defineAssetKey('crops', 'res-battle', 'config/crops', 'JsonAsset');
    assert.equal((await acquireLubanTable(assets, key, tableType, owner)).getData().id, 101);
    owner.dispose();
    assert.equal(released, 1);
    assets.dispose();
});

test('lists view ownership, table workbooks and command options without modifying assets', async () => {
    const help = await runForgeCli(['--help']);
    assert.equal(help.ok, true);
    const { commands } = help.summary as { commands: Record<string, { options: Record<string, string> }> };
    assert.equal(commands.table.options['--write'], 'boolean');
    const list = await runForgeCli(['explain']);
    assert.deepEqual(list.diagnostics, []);
    assert.ok('views' in list.summary && Array.isArray(list.summary.views));
    const shop = list.summary.views.find((view: { id: string }) => view.id === 'lobby.shop-popup');
    assert.equal(shop.entry, 'assets/code/lobby/LobbyModuleEntry.ts');
    assert.ok(shop.binding.endsWith('LobbyShopPopupBinding.ts'));
    const missing = await runForgeCli(['explain', 'lobby.shop']);
    assert.equal(missing.ok, false);
    assert.match(missing.diagnostics.at(-1)?.hint ?? '', /lobby.shop-popup/);
    const tables = await runForgeCli(['table']);
    assert.ok('tables' in tables.summary && Array.isArray(tables.summary.tables));
    assert.ok(tables.summary.tables.some((row: { full_name: string }) => row.full_name === 'TbShopItems'));
    assert.equal(
        (
            await runForgeCli([
                'asset-keys',
                '--bundleDir',
                'assets/res/lobby',
                '--bundle',
                'res-lobby',
                '--const',
                'bad-name',
            ])
        ).diagnostics[0].code,
        'FORGE_ASSET_KEY_IDENTIFIER',
    );
});
