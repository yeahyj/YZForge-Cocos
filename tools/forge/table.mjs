import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import XlsxPopulate from 'xlsx-populate';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { compileLuban, unsafeIntegerIssue } from './luban.mjs';

function isChild(dir, path) {
    const from = relative(dir, path);
    return from !== '' && !isAbsolute(from) && from !== '..' && !from.startsWith('..' + sep);
}

function childFile(dir, name) {
    const path = resolve(dir, name);
    if (!isChild(dir, path)) throw Error('Expected a path inside ' + dir + ': ' + name);
    return path;
}

export function rowsOf(book) {
    if (book.sheets().length !== 1) throw Error('Expected a single-sheet Luban source workbook.');
    const sheet = book.sheet(0);
    const range = sheet.usedRange();
    if (!range || range.startCell().address() !== 'A1') throw Error('Expected a ##var header at A1.');
    const [fields, ...rows] = range.value();
    if (fields[0] !== '##var') throw Error('Expected a ##var header at A1.');
    return { sheet, fields, rows };
}

function uniqueRow(rows, column, key) {
    if (column < 1) throw Error('Missing key column.');
    const matches = rows.flatMap((row, i) =>
        !row[0] && row[column] != null && String(row[column]) === key ? [i] : [],
    );
    if (matches.length !== 1) throw Error('Expected exactly one row for key ' + key + ', found ' + matches.length);
    return matches[0];
}

export async function commitWorkbook(path, original, bytes) {
    const lockPath = path + '.forge-lock';
    const lock = await open(lockPath, 'wx');
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
        if (!(await readFile(path)).equals(original)) throw Error('Source workbook changed. Read the row again.');
        await writeFile(temp, bytes, { flag: 'wx' });
        await rename(temp, path);
    } finally {
        await lock.close();
        await Promise.all([rm(temp, { force: true }), rm(lockPath, { force: true })]);
    }
}

/** @returns {Promise<{ok:boolean, command:string, status:string, diagnostics:Array<{code:string, message:string, file?:string, hint?:string}>, summary:{tables?:Record<string, unknown>[],dataDir?:string,file?:string, sheet?:string, change?:object, written?:boolean, row?:Record<string, unknown>}}>} */
export async function tableCommand(root, config, flags) {
    try {
        const list = Object.keys(flags).length === 0;
        if (!list && (typeof flags.name !== 'string' || typeof flags.key !== 'string'))
            throw Error('Usage: table --name <table> --key <key> [--set <field> --value <value> [--write]]');
        const editing = flags.set !== undefined || flags.value !== undefined || flags.write !== undefined;
        if (
            editing &&
            (typeof flags.set !== 'string' ||
                typeof flags.value !== 'string' ||
                (flags.write !== undefined && flags.write !== true))
        )
            throw Error('Use --set and --value together. --write takes no value.');
        const confPath = resolve(root, config.conf);
        const sourceDir = dirname(confPath);
        const sourceRoot = isChild(root, confPath) ? root : sourceDir;
        const conf = JSON.parse(await readFile(confPath, 'utf8'));
        const dataDir = childFile(sourceRoot, resolve(sourceDir, conf.dataDir));
        const schemas = conf.schemaFiles.map((schema) => ({
            ...schema,
            fileName: childFile(sourceRoot, resolve(sourceDir, schema.fileName)),
        }));
        const registries = schemas.filter((f) => f.type === 'table' && f.fileName.endsWith('.xlsx'));
        if (registries.length !== 1) throw Error('Expected one .xlsx table registry in luban.conf.');
        const registry = rowsOf(await XlsxPopulate.fromFileAsync(registries[0].fileName));
        if (list) {
            const fields = ['full_name', 'input', 'index', 'mode', 'output'];
            const tables = registry.rows
                .filter((row) => !row[0] && row[registry.fields.indexOf('full_name')])
                .map((row) =>
                    Object.fromEntries(fields.map((key) => [key, row[registry.fields.indexOf(key)] ?? null])),
                );
            return createCliReport('table', [], { tables, dataDir: toPosixPath(relative(root, dataDir)) });
        }
        const entry = registry.rows[uniqueRow(registry.rows, registry.fields.indexOf('full_name'), flags.name)];
        const get = (name) => entry[registry.fields.indexOf(name)];
        const input = get('input');
        if ((get('mode') || 'map') !== 'map' || typeof input !== 'string' || !/^[^,;#@]+\.xlsx$/i.test(input))
            throw Error('Expected a map table backed by one .xlsx file.');
        if (isAbsolute(input)) throw Error('Table input must be relative to the configured dataDir.');
        const path = childFile(dataDir, input);
        const original = await readFile(path);
        const book = await XlsxPopulate.fromDataAsync(original);
        const { sheet, fields, rows } = rowsOf(book);
        const keyField = get('index') || fields[1];
        const offset = uniqueRow(rows, fields.indexOf(keyField), flags.key);
        const row = rows[offset];
        const summary = {
            table: flags.name,
            key: flags.key,
            file: toPosixPath(relative(root, path)),
            sheet: sheet.name(),
        };
        if (!editing) {
            const values = Object.fromEntries(fields.flatMap((f, i) => (i && f ? [[f, row[i] ?? null]] : [])));
            return createCliReport('table', [], { ...summary, row: values });
        }
        const column = fields.indexOf(flags.set);
        if (column < 1 || flags.set === keyField) throw Error('Expected an existing non-key field: ' + flags.set);
        const cell = sheet.cell(offset + 2, column + 1);
        const before = cell.value() ?? null;
        const type = String(rows.find((r) => r[0] === '##type')?.[column]).split('#', 1)[0];
        let after = flags.value;
        if (type === 'bool' && /^(?:true|false)$/.test(after)) after = after === 'true';
        if (/^(?:byte|short|int|long|float|double)$/.test(type) && after.trim()) {
            const number = Number(after);
            if (Number.isInteger(number) && !Number.isSafeInteger(number)) {
                if (type !== 'float' && type !== 'double')
                    return createCliReport('table', [unsafeIntegerIssue(after, flags.set, summary.file)], {
                        ...summary,
                        written: false,
                    });
            } else if (Number.isFinite(number)) after = number;
        }
        const change = { field: flags.set, before, after };
        if (before === after) return createCliReport('table', [], { ...summary, change, written: false });
        // Rewriting a formula workbook with xlsx-populate would discard Excel's cached results for Luban.
        let formulaCell;
        sheet.usedRange().forEach((candidate) => {
            if (!formulaCell && candidate.formula() !== undefined) formulaCell = candidate.address();
        });
        if (formulaCell) throw Error('Edit this workbook in Excel to recalculate its formula at ' + formulaCell + '.');
        cell.value(after);
        const bytes = await book.outputAsync({ type: 'nodebuffer' });
        const stage = await mkdtemp(join(tmpdir(), 'forge-table-'));
        try {
            // Mirror only declared inputs, preserving the relative paths used by Luban and its diagnostics.
            const staged = (source) => join(stage, relative(sourceRoot, source));
            const inputs = new Set([dataDir, ...schemas.map((schema) => schema.fileName)]);
            for (const source of inputs) await cp(source, staged(source), { recursive: true });
            const stagedConf = staged(confPath);
            const fromConf = (file) => toPosixPath(relative(sourceDir, file)) || '.';
            await mkdir(dirname(stagedConf), { recursive: true });
            await writeFile(
                stagedConf,
                JSON.stringify({
                    ...conf,
                    dataDir: fromConf(dataDir),
                    schemaFiles: schemas.map((schema) => ({ ...schema, fileName: fromConf(schema.fileName) })),
                }),
            );
            await writeFile(staged(path), bytes);
            const { diagnostics } = await compileLuban(root, config, { stagedConf });
            if (diagnostics.length)
                return createCliReport('table', diagnostics, { ...summary, change, written: false });
            if (flags.write) await commitWorkbook(path, original, bytes);
            return createCliReport('table', [], { ...summary, change, written: flags.write === true });
        } finally {
            await rm(stage, { recursive: true, force: true });
        }
    } catch (error) {
        return createCliReport('table', [createDiagnostic('FORGE_TABLE_EDIT_INVALID', error.message)]);
    }
}
