import { cp, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import XlsxPopulate from 'xlsx-populate';
import { createCliReport, createDiagnostic } from './diagnostics.mjs';
import { describeFeature } from './feature-templates.mjs';
import { formatWithPrettier } from './format.mjs';
import { compileLuban } from './luban.mjs';
import { applyLubanOutputs } from './luban-outputs.mjs';
import { createClient } from './mcp.mjs';
import { commitWorkbook, rowsOf } from './table.mjs';

const registryFile = 'project-settings/luban/__tables__.xlsx';
const configFile = 'forge.config.json';
const sourceDir = 'config-tables';
const types = new Map([
    ['int', 0],
    ['long', 0],
    ['float', 0],
    ['double', 0],
    ['string', 'example'],
    ['bool', false],
]);

function columns(text = 'name:string') {
    const result = new Map([['id', 'int']]);
    for (const entry of text.split(',')) {
        const [, name, type] = /^([a-z][a-zA-Z0-9_]*):([a-z]+)$/.exec(entry.trim()) ?? [];
        if (name === 'constructor' || name === 'resolve') throw Error('Reserved Luban row member: ' + name);
        if (!types.has(type) || result.has(name))
            throw Error(
                'Expected distinct field:type pairs after the built-in id:int. Supported types: ' +
                    [...types.keys()].join(', '),
            );
        result.set(name, type);
    }
    return result;
}

async function workbook(spec, fields) {
    const book = await XlsxPopulate.fromBlankAsync();
    const sheet = book.sheet(0).name(spec.slug.slice(0, 31));
    const rows = [
        ['##var', ...fields.keys()],
        ['##type', ...fields.values()],
        ['##group', ...Array(fields.size).fill('c')],
        ['##', '编号', ...[...fields.keys()].slice(1)],
    ];
    if (!spec.empty) rows.push([null, 1, ...[...fields.values()].slice(1).map((type) => types.get(type))]);
    sheet.cell('A1').value(rows);
    return book.outputAsync({ type: 'nodebuffer' });
}

async function registration(original, entry) {
    const book = await XlsxPopulate.fromDataAsync(original);
    const { sheet, fields, rows } = rowsOf(book);
    for (const field of Object.keys(entry)) {
        const i = fields.indexOf(field);
        if (i < 1 || fields.lastIndexOf(field) !== i) throw Error('Invalid registry column: ' + field);
        if (
            ['full_name', 'value_type', 'output', 'input'].includes(field) &&
            rows.some((r) => !r[0] && String(r[i]).toLowerCase() === entry[field].toLowerCase())
        )
            throw Error('Duplicate ' + field + ': ' + entry[field]);
    }
    sheet.usedRange().forEach((cell) => {
        if (cell.formula() !== undefined) throw Error('Update formula-based registries in Excel.');
    });
    for (const [field, value] of Object.entries(entry))
        sheet.cell(rows.length + 2, fields.indexOf(field) + 1).value(value);
    return book.outputAsync({ type: 'nodebuffer' });
}

async function checkPath(root, path, mustExist = false) {
    let current = root;
    const parts = path.split('/');
    for (const part of parts) {
        if (!part || part === '..' || part === '.' || part.includes('\\') || part.includes(':'))
            throw Error('Invalid path ' + path);
        current = join(current, part);
        const stat = await lstat(current).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
        if (!stat) {
            if (mustExist) throw Error('Missing file ' + path);
            return;
        }
        if (stat.isSymbolicLink()) throw Error('Refusing linked path ' + path);
    }
    if (!mustExist) throw Error('Destination already exists: ' + path);
}

// Publish validated sources together. Existing files are replaced only if unchanged.
async function publish(root, workbookPath, bytes, updates) {
    const file = join(root, workbookPath);
    const committed = [];
    const handle = await open(file, 'wx');
    try {
        try {
            await handle.writeFile(bytes);
        } finally {
            await handle.close();
        }
        for (const change of updates) {
            await commitWorkbook(change.path, change.before, change.after);
            committed.push(change);
        }
    } catch (error) {
        for (const change of committed.reverse()) await commitWorkbook(change.path, change.after, change.before);
        if ((await readFile(file)).equals(bytes)) await rm(file);
        throw error;
    }
}

export async function createTable(root, project, id, flags) {
    const summary = { kind: 'table', id, dryRun: !flags.write, written: false };
    try {
        if (flags.layer || !id.includes('.'))
            throw Error('Use new table <domain>.<name> [--fields name:string,score:int] [--empty] [--write].');
        const spec = describeFeature(['store', id], flags, project.layout);
        const fields = columns(flags.fields);
        const base = spec.store.slice(0, -5);
        const name = 'Tb' + base;
        const output = spec.domain + '-' + spec.slug;
        const input = output + '.xlsx';
        const workbookPath = sourceDir + '/' + input;
        const directory = 'assets/res/' + spec.domain + '/config';
        const bundle = project.layout.resourceBundles?.['assets/res/' + spec.domain];
        const config = project.luban;
        if (
            !bundle ||
            config?.conf !== 'project-settings/luban/luban.conf' ||
            config.codeOut !== 'assets/code/shared/contracts/cfg'
        )
            throw Error('Expected a configured resource domain and the standard Forge Luban layout.');
        const destination = directory + '/' + output + '.json';
        for (const path of [registryFile, configFile, config.conf, sourceDir]) await checkPath(root, path, true);
        for (const path of [workbookPath, destination, destination + '.meta']) await checkPath(root, path);
        const conf = JSON.parse(await readFile(join(root, config.conf), 'utf8'));
        const registries = conf.schemaFiles.filter((file) => file.type === 'table');
        if (
            conf.dataDir !== '../../config-tables' ||
            registries.length !== 1 ||
            registries[0].fileName !== '__tables__.xlsx'
        )
            throw Error('Expected the standard Forge dataDir and table registry.');
        if (config.dataRoutes?.[output] || config.projections?.[output])
            throw Error('Output already configured: ' + output);
        const route = directory !== config.dataOut;
        const registry = resolve(root, registryFile);
        const before = await readFile(registry);
        const after = await registration(before, {
            full_name: name,
            value_type: base + 'Row',
            read_schema_from_file: true,
            input,
            index: 'id',
            mode: 'map',
            group: 'c',
            output,
        });
        const updates = [{ path: registry, before, after }];
        const path = join(root, configFile);
        const raw = await readFile(path);
        if (JSON.stringify(JSON.parse(raw.toString())) !== JSON.stringify(project))
            throw Error('Project configuration changed. Retry.');
        const next = structuredClone(project);
        if (route) {
            (next.luban.dataRoutes ??= {})[output] = directory;
            updates.push({
                path,
                before: raw,
                after: Buffer.from(await formatWithPrettier(JSON.stringify(next), path)),
            });
        }
        Object.assign(summary, {
            name,
            fields: Object.fromEntries(fields),
            files: [workbookPath, registryFile, ...(route ? [configFile] : [])],
            asset: {
                id: spec.domain + '/' + spec.slug + '-table',
                bundle,
                path: 'config/' + output,
                type: 'JsonAsset',
            },
            next: flags.write
                ? ['npm run generate', 'npm run verify']
                : [
                      'npm run forge -- new table ' +
                          id +
                          (flags.fields
                              ? ' --fields ' +
                                [...fields.entries()]
                                    .slice(1)
                                    .map((pair) => pair.join(':'))
                                    .join(',')
                              : '') +
                          (spec.empty ? ' --empty' : '') +
                          ' --write',
                  ],
        });
        const bytes = await workbook(spec, fields);
        const stage = await mkdtemp(join(tmpdir(), 'forge-new-table-'));
        let plan;
        try {
            for (const dir of ['project-settings/luban', sourceDir])
                await cp(join(root, dir), join(stage, dir), {
                    recursive: true,
                    filter: async (src) => {
                        if ((await lstat(src)).isSymbolicLink()) throw Error('Unsupported linked Luban input: ' + src);
                        return true;
                    },
                });
            await writeFile(join(stage, registryFile), after);
            await writeFile(join(stage, workbookPath), bytes, { flag: 'wx' });
            const result = await compileLuban(root, next.luban, {
                stagedConf: join(stage, config.conf),
                planOnly: true,
            });
            if (result.diagnostics.length) return createCliReport('new', result.diagnostics, summary);
            plan = result.plan;
            summary.outputs = plan.changes;
            summary.generated = [...new Set(plan.changes.flatMap(({ from, path }) => (from ? [from, path] : [path])))];
            summary.requiresCreator = plan.moves.length > 0;
            if (!flags.write && summary.requiresCreator) summary.next.unshift('npm run forge -- doctor --editor');
        } finally {
            await rm(stage, { recursive: true, force: true });
        }
        if (!flags.write) return createCliReport('new', [], summary);
        let editor;
        if (summary.requiresCreator) {
            try {
                editor = createClient(root);
                await editor.call('get_project_info');
            } catch (error) {
                summary.next = ['npm run forge -- doctor --editor'];
                return createCliReport(
                    'new',
                    [
                        createDiagnostic(
                            'FORGE_NEW_TABLE_EDITOR',
                            'Moving or deleting existing assets requires the project editor. ' + error.message,
                            {
                                hint: 'Open this project in Creator and run npm run forge -- doctor --editor before retrying.',
                            },
                        ),
                    ],
                    summary,
                );
            }
        }
        await publish(root, workbookPath, bytes, updates);
        summary.written = true;
        // AssetDB owns UUIDs. Keep valid source files on import failure so generate can resume safely.
        await applyLubanOutputs(root, next.luban, plan, editor);
        return createCliReport('new', [], summary);
    } catch (error) {
        return createCliReport(
            'new',
            [
                createDiagnostic('FORGE_NEW_TABLE', error.message, {
                    hint: summary.written
                        ? 'Luban sources saved. Retry npm run generate after resolving the asset error.'
                        : 'Review the table declaration and project configuration.',
                }),
            ],
            summary,
        );
    }
}
