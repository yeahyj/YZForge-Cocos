import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveDotnet8 } from '../tools/forge/luban.mjs';
import { runForgeCli } from '../tools/forge/cli.mjs';

const XlsxPopulate = createRequire(import.meta.url)('xlsx-populate') as typeof import('./helpers/workbook');

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'forge-tables-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'config-tables'));
    const base = join(dir, 'project-settings/luban');
    await mkdir(base, { recursive: true });
    const book = await XlsxPopulate.fromBlankAsync();
    book.sheet(0)
        .cell('A1')
        .value([
            [
                '##var',
                'full_name',
                'value_type',
                'read_schema_from_file',
                'input',
                'index',
                'mode',
                'group',
                'comment',
                'tags',
                'output',
            ],
            ['##', '表名'],
        ]);
    await book.toFileAsync(join(base, '__tables__.xlsx'));
    await writeFile(
        join(base, 'luban.conf'),
        JSON.stringify({
            groups: [{ names: ['c'], default: true }],
            schemaFiles: [{ type: 'table', fileName: '__tables__.xlsx' }],
            dataDir: '../../config-tables',
            targets: [{ name: 'client', manager: 'Tables', groups: ['c'], topModule: '' }],
            xargs: [],
        }),
    );
    const project = {
        layout: {
            defaultDomain: 'lobby',
            features: { 'assets/code/lobby': 'code-lobby', 'assets/code/extra': 'code-extra' },
            resourceBundles: { 'assets/res/lobby': 'res-lobby', 'assets/res/extra': 'res-extra' },
        },
        luban: {
            codeOut: 'assets/code/shared/contracts/cfg',
            dataOut: 'assets/res/lobby/config',
            conf: 'project-settings/luban/luban.conf',
            dll: resolve('tools/luban/bin/Luban.dll'),
            outputManifest: 'project-settings/luban/outputs.json',
        },
    };
    await writeFile(join(dir, 'forge.config.json'), JSON.stringify(project));
    const dotnet = await resolveDotnet8(process.cwd());
    assert.ok(dotnet);
    if (dotnet !== 'dotnet') {
        const path = process.env.PATH;
        process.env.PATH = dirname(dotnet) + delimiter + (path ?? '');
        t.after(() => {
            if (path === undefined) delete process.env.PATH;
            else process.env.PATH = path;
        });
    }
    const read = (path: string) => readFile(join(dir, path), 'utf8');
    // Check the public JSON report without starting another Node process for each command.
    const run = async (...args: string[]) => JSON.parse(JSON.stringify(await runForgeCli(args, dir)));
    return { dir, read, run };
}

test('new table previews and strictly exports an Excel map with an isolated resource route', async (t) => {
    const { dir, read, run } = await fixture(t);
    const before = await read('forge.config.json');
    const args = ['new', 'table', 'extra.food', '--fields', 'name:string,cost:int,unlocked:bool'];
    const preview = await run(...args);
    assert.equal(preview.ok, true);
    assert.equal(preview.summary.name, 'TbExtraFood');
    assert.equal(preview.summary.asset.bundle, 'res-extra');
    assert(
        preview.summary.outputs.some(
            (item: { path: string; action: string }) =>
                item.path === 'project-settings/luban/outputs.json' && item.action === 'create',
        ),
    );
    assert.equal(await read('forge.config.json'), before);
    await assert.rejects(read('config-tables/extra-food.xlsx'), { code: 'ENOENT' });
    const result = await run(...args, '--write');
    assert.equal(result.summary.written, true);
    assert.deepEqual(result.summary.outputs, preview.summary.outputs);
    assert.equal(JSON.parse(await read('forge.config.json')).luban.dataRoutes['extra-food'], 'assets/res/extra/config');
    assert.match(await read('assets/code/shared/contracts/cfg/schema.ts'), /class TbExtraFood/);
    const path = 'assets/res/extra/config/extra-food.json';
    const rows = JSON.parse(await read(path));
    assert.deepEqual(rows, [{ id: 1, name: 'example', cost: 0, unlocked: false }]);
    const readBack = await run('table', '--name', 'TbExtraFood', '--key', '1');
    assert.deepEqual(readBack.summary.row, rows[0]);
    assert.equal((await run('config', '--check')).ok, true);
    const meta = await read(path + '.meta');
    assert.equal((await runForgeCli([...args, '--write'], dir)).ok, false);
    assert.equal(await read(path + '.meta'), meta);
    const blank = await run('new', 'table', 'lobby.quests', '--empty', '--write');
    assert.equal(blank.ok, true);
    assert.deepEqual(JSON.parse(await read('assets/res/lobby/config/lobby-quests.json')), []);
    assert.equal(await read(path + '.meta'), meta);
});

test('new table refuses malformed declarations before writing any source', async (t) => {
    const { dir, read } = await fixture(t);
    const before = await read('forge.config.json');
    for (const spec of [
        ['../bad'],
        ['extra.invalid', '--fields', 'id:int'],
        ['extra.invalid', '--fields', 'resolve:string'],
        ['extra.invalid', '--fields', 'constructor:string'],
        ['extra.invalid', '--fields', 'x:int,x:long'],
        ['extra.invalid', '--fields', 'value:executable'],
        ['extra.invalid', '--layer', 'popup'],
    ]) {
        const result = await runForgeCli(['new', 'table', ...spec, '--write'], dir);
        assert.equal(result.ok, false);
    }
    assert.equal(await read('forge.config.json'), before);
    await assert.rejects(read('config-tables/extra-invalid.xlsx'), { code: 'ENOENT' });
});

const schema = 'assets/code/shared/contracts/cfg/schema.ts';
const manifest = 'project-settings/luban/outputs.json';
const food = 'assets/res/lobby/config/lobby-food.json';
const source = 'config-tables/lobby-food.xlsx';

test('rejects unsafe long values in edits and strict exports while preserving both safe endpoints and string IDs', async (t) => {
    const { dir, read, run } = await fixture(t);
    const result = await run('new', 'table', 'lobby.food', '--fields', 'price:long,min:long,serial:string', '--write');
    assert.deepEqual(result.diagnostics, []);
    const workbook = join(dir, source);
    const original = await readFile(workbook);
    const args = ['table', '--name', 'TbLobbyFood', '--key', '1', '--set'];
    const serial = '9007199254740993';
    for (const value of [serial, '-9007199254740992']) {
        const error = await runForgeCli([...args, 'price', '--value=' + value, '--write'], dir);
        assert.equal(error.diagnostics[0].code, 'FORGE_LUBAN_UNSAFE_INTEGER');
        assert.equal(error.diagnostics[0].file, source);
        assert(error.diagnostics[0].message.includes(value));
        assert.deepEqual(await readFile(workbook), original);
    }
    for (const [field, value] of [
        ['price', Number.MAX_SAFE_INTEGER],
        ['min', Number.MIN_SAFE_INTEGER],
        ['serial', serial],
    ] as const) {
        const edit = await run(...args, field, '--value=' + value, '--write');
        assert.deepEqual(edit.diagnostics, []);
        assert.equal(edit.summary.written, true);
    }
    assert.equal((await run('config')).ok, true);
    const { TbLobbyFood } = await import(pathToFileURL(join(dir, schema)).href);
    const json = await read(food);
    const row = new TbLobbyFood(JSON.parse(json)).get(1);
    assert.equal(row.price, Number.MAX_SAFE_INTEGER);
    assert.equal(row.min, Number.MIN_SAFE_INTEGER);
    assert.equal(row.serial, serial);
    const before = await read(manifest);
    const book = await XlsxPopulate.fromFileAsync(workbook);
    book.sheet(0).cell('C5').value(serial);
    await book.toFileAsync(workbook);
    for (const command of [
        ['config', '--check'],
        ['config'],
        ['new', 'table', 'lobby.unsafe', '--write'],
        [...args, 'serial', '--value', 'changed', '--write'],
    ]) {
        const error = await run(...command);
        assert.equal(error.diagnostics[0].code, 'FORGE_LUBAN_UNSAFE_INTEGER');
        assert.equal(error.diagnostics[0].file, food);
        assert(error.diagnostics[0].message.includes(serial));
        assert.match(error.diagnostics[0].message, /price/);
        assert.equal(await read(food), json);
        assert.equal(await read(manifest), before);
    }
    await assert.rejects(read('config-tables/lobby-unsafe.xlsx'), { code: 'ENOENT' });
});

test('new table shares a complete preview with publication, including pending workbook and projection changes', async (t) => {
    const { dir, read, run } = await fixture(t);
    const projection = 'assets/res/lobby/config/public-food.json';
    const drink = 'assets/res/lobby/config/lobby-drink.json';
    assert.equal((await run('new', 'table', 'lobby.food', '--write')).ok, true);
    const project = JSON.parse(await read('forge.config.json'));
    project.luban.projections = { 'public-food': { source: 'lobby-food', fields: ['id', 'name'] } };
    const save = () => writeFile(join(dir, 'forge.config.json'), JSON.stringify(project));
    await save();
    assert.equal((await run('config')).ok, true);
    async function editWorkbook(text: string) {
        const path = join(dir, source);
        const book = await XlsxPopulate.fromFileAsync(path);
        book.sheet(0).cell('C5').value(text);
        await book.toFileAsync(path);
    }
    await editWorkbook('fresh');
    const args = ['new', 'table', 'lobby.drink'];
    const preview = await run(...args);
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(preview.summary.requiresCreator, false);
    assert.deepEqual(preview.summary.outputs, [
        { action: 'update', path: schema },
        { action: 'create', path: drink },
        { action: 'create', path: drink + '.meta' },
        { action: 'update', path: food },
        { action: 'update', path: projection },
        { action: 'update', path: manifest },
    ]);
    assert.equal(JSON.parse(await read(food))[0].name, 'example');
    assert.equal(JSON.parse(await read(projection))[0].name, 'example');
    const applied = await run(...args, '--write');
    assert.deepEqual(applied.diagnostics, []);
    assert.deepEqual(applied.summary.outputs, preview.summary.outputs);
    assert.equal(JSON.parse(await read(food))[0].name, 'fresh');
    assert.equal(JSON.parse(await read(projection))[0].name, 'fresh');
    assert.equal((await run('config', '--check')).ok, true);

    // Changing the route and dropping a projection requires identity-preserving AssetDB operations.
    delete project.luban.projections;
    project.luban.dataRoutes = { 'lobby-food': 'assets/res/extra/config' };
    await save();
    await editWorkbook('rerouted');
    const moved = 'assets/res/extra/config/lobby-food.json';
    const before = await read(manifest);
    const next = ['new', 'table', 'lobby.rewards'];
    const dry = await run(...next);
    assert.deepEqual(dry.diagnostics, []);
    assert.equal(dry.summary.requiresCreator, true);
    assert.deepEqual(dry.summary.outputs.slice(0, 4), [
        { action: 'move', from: food, path: moved },
        { action: 'move', from: food + '.meta', path: moved + '.meta' },
        { action: 'delete', path: projection },
        { action: 'delete', path: projection + '.meta' },
    ]);
    assert.deepEqual(
        dry.summary.outputs
            .filter((item: { path: string }) => item.path === moved)
            .map((item: { action: string }) => item.action),
        ['move', 'update'],
    );
    for (const path of [food, moved, manifest, projection]) assert(dry.summary.generated.includes(path));
    assert(!dry.summary.generated.includes(drink));
    const offline = await run(...next, '--write');
    assert.equal(offline.diagnostics[0].code, 'FORGE_NEW_TABLE_EDITOR');
    assert.equal(offline.summary.written, false);
    assert.deepEqual(offline.summary.outputs, dry.summary.outputs);
    assert.equal(await read(manifest), before);
    assert.equal(JSON.parse(await read(food))[0].name, 'fresh');
    assert.equal(JSON.parse(await read(projection))[0].name, 'fresh');
    await assert.rejects(read('config-tables/lobby-rewards.xlsx'), { code: 'ENOENT' });
    await assert.rejects(read(moved), { code: 'ENOENT' });
});
