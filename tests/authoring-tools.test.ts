import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import XlsxPopulate from 'xlsx-populate';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
import { tableCommand } from '../tools/forge/table.mjs';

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
    const read = { name: 'TbShopItems', key: 'gem_pouch' };
    const query = await tableCommand(root, config, read);
    assert.deepEqual(query.diagnostics, []);
    const source = resolve(root, query.summary.file);
    assert.ok(source.startsWith(fixtureTables + sep));
    const fixture = await XlsxPopulate.fromFileAsync(source);
    const sheetName = '商品配置测试';
    fixture.sheet(0).name(sheetName);
    await fixture.toFileAsync(source);
    const original = await readFile(source);
    const edit = { ...read, set: 'costGold', value: '35' };
    const preview = await tableCommand(root, config, edit);
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(preview.summary.sheet, sheetName);
    assert.deepEqual(preview.summary.change, { field: 'costGold', before: 30, after: 35 });
    assert.deepEqual(await readFile(source), original);
    const invalid = await tableCommand(root, config, { ...edit, value: 'invalid', write: true });
    assert.equal(invalid.diagnostics[0].code, 'FORGE_LUBAN_ERROR');
    assert.equal(invalid.diagnostics[0].file, relative(root, source).replaceAll('\\', '/'));
    assert.ok(invalid.diagnostics[0].hint.includes(sheetName));
    assert.match(invalid.diagnostics[0].hint, /E6/);
    assert.deepEqual(await readFile(source), original);
    const otherRow = { name: read.name, key: 'daily_free' };
    const beforeOther = (await tableCommand(root, config, otherRow)).summary.row;
    assert.equal((await tableCommand(root, config, { ...edit, write: true })).summary.written, true);
    assert.equal((await tableCommand(root, config, read)).summary.row.costGold, 35);
    assert.deepEqual((await tableCommand(root, config, otherRow)).summary.row, beforeOther);
    const book = await XlsxPopulate.fromFileAsync(source);
    book.sheet(0).cell('F5').formula('10+10');
    await book.toFileAsync(source);
    const withFormula = await readFile(source);
    const formulaEdit = await tableCommand(root, config, { ...edit, value: '36', write: true });
    assert.match(formulaEdit.diagnostics[0].message, /formula at F5/);
    assert.deepEqual(await readFile(source), withFormula);
});

test('the binding gate detects Cocos find imports and allows Array.find', async (t) => {
    const work = await mkdtemp(join(tmpdir(), 'forge-bind-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    await writeFile(join(work, 'bindings.json'), '{}');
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
    const result = await auditGameBindings(work, { scripts: ['*.ts'], assets: ['*.prefab'], schema: 'bindings.json' });
    assert.deepEqual(
        result.diagnostics
            .filter((d: { code: string }) => d.code === 'FORGE_BINDING_UNTYPED')
            .map((d: { line: number }) => d.line),
        [1, 4],
    );
});
