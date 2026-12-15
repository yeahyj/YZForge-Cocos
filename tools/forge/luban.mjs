import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { applyLubanOutputs, planLubanOutputs } from './luban-outputs.mjs';

function execProc(bin, args, cwd) {
    return new Promise((done) => {
        const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        child.stdout.on('data', (b) => out.push(b));
        child.stderr.on('data', (b) => err.push(b));
        child.on('error', (error) => done({ code: 1, stdout: '', stderr: error.message }));
        child.on('close', (code) =>
            done({
                code: code ?? 1,
                stdout: Buffer.concat(out).toString('utf8'),
                stderr: Buffer.concat(err).toString('utf8'),
            }),
        );
    });
}

async function fileExists(p) {
    return Boolean(await stat(p).catch(() => null));
}

export async function resolveDotnet8(root) {
    const localBin = resolve(root, 'tools/luban/.dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
    // Luban.runtimeconfig.json 固定 net8.0。只安装其他主版本时仍需准备 .NET 8。
    const candidates = (await fileExists(localBin)) ? [localBin, 'dotnet'] : ['dotnet'];
    for (const bin of candidates) {
        const probe = await execProc(bin, ['--list-runtimes'], root);
        if (probe.code === 0 && /Microsoft\.NETCore\.App 8\./.test(probe.stdout)) return bin;
    }
    return null;
}

export async function setupLubanToolchain(root = process.cwd()) {
    const lubanRoot = resolve(root, 'tools/luban');
    const binDir = resolve(lubanRoot, 'bin');
    const dotnetDir = resolve(lubanRoot, '.dotnet');
    await mkdir(lubanRoot, { recursive: true });

    const dllPath = resolve(binDir, 'Luban.dll');
    if (!(await fileExists(dllPath))) {
        const tmpRepo = await mkdtemp(join(tmpdir(), 'forge-luban-fetch-'));
        try {
            const clone = await execProc(
                'git',
                [
                    'clone',
                    '--depth',
                    '1',
                    '--filter=blob:none',
                    '--sparse',
                    'https://gitee.com/focus-creative-games/luban_examples.git',
                    tmpRepo,
                ],
                root,
            );
            if (clone.code !== 0) throw new Error(`Failed cloning Luban binary mirror: ${clone.stderr}`);
            const sparse = await execProc('git', ['-C', tmpRepo, 'sparse-checkout', 'set', 'Tools/Luban'], root);
            if (sparse.code !== 0) throw new Error(`Failed sparse-checkout Tools/Luban: ${sparse.stderr}`);
            const source = join(tmpRepo, 'Tools/Luban');
            if (!(await fileExists(join(source, 'Luban.dll')))) throw Error('Luban.dll missing from mirror');
            await cp(source, binDir, { recursive: true, force: false });
        } finally {
            await rm(tmpRepo, { recursive: true, force: true });
        }
    }

    let dotnetBin = await resolveDotnet8(root);
    if (!dotnetBin) {
        await mkdir(dotnetDir, { recursive: true });
        const stage = await mkdtemp(join(tmpdir(), 'forge-dotnet-'));
        try {
            const windows = process.platform === 'win32';
            const script = windows ? 'dotnet-install.ps1' : 'dotnet-install.sh';
            const path = join(stage, script);
            const res = await fetch('https://dot.net/v1/' + script);
            if (!res.ok) throw Error('Failed downloading ' + script + ': HTTP ' + res.status);
            await writeFile(path, await res.text(), { flag: 'wx' });
            const install = windows
                ? await execProc(
                      'pwsh',
                      [
                          '-NoProfile',
                          '-File',
                          path,
                          '-Channel',
                          '8.0',
                          '-Runtime',
                          'dotnet',
                          '-InstallDir',
                          dotnetDir,
                          '-NoPath',
                      ],
                      root,
                  )
                : await execProc(
                      'bash',
                      [path, '--channel', '8.0', '--runtime', 'dotnet', '--install-dir', dotnetDir, '--no-path'],
                      root,
                  );
            if (install.code !== 0) throw new Error('dotnet-install failed: ' + (install.stderr || install.stdout));
        } finally {
            await rm(stage, { recursive: true, force: true });
        }
        dotnetBin = await resolveDotnet8(root);
    }

    if (!dotnetBin) throw Error('Unable to locate the installed .NET 8 runtime');
    return { dotnetBin, dllPath };
}

/** 从严格导出的单一数据源提取其他分包需要的列，保留表内顺序。 */
export function projectLubanRows(rows, { fields, key }) {
    if (!Array.isArray(rows)) throw Error('Expected a JSON array');
    if (
        !Array.isArray(fields) ||
        !fields.length ||
        fields.some((field) => typeof field !== 'string' || !field) ||
        new Set(fields).size !== fields.length
    )
        throw Error('Expected a list of distinct field names');
    if (key !== undefined && !fields.includes(key)) throw Error('Missing key in fields: ' + key);
    const seen = new Set();
    return rows.map((row, index) => {
        const result = Object.fromEntries(
            fields.map((field) => {
                if (!row || !Object.hasOwn(row, field)) throw Error(`Missing ${field} at row ${index + 1}`);
                return [field, row[field]];
            }),
        );
        if (key !== undefined) {
            const id = result[key];
            if (typeof id !== 'number' && typeof id !== 'string') throw Error('Expected string or numeric key ' + key);
            if (seen.has(id)) throw Error(`Duplicate ${key}=${id} at row ${index + 1}`);
            seen.add(id);
        }
        return result;
    });
}

/** TypeScript uses number for Luban long. Reject unsafe integer tokens before any projection or formatting. */
export function unsafeIntegerIssue(raw, field, file) {
    return createDiagnostic(
        'FORGE_LUBAN_UNSAFE_INTEGER',
        'Integer ' + raw + ' in ' + field + ' exceeds the safe JavaScript range (-9007199254740991..9007199254740991).',
        { file, hint: 'Use a string field to preserve larger identifiers and exact integer values.' },
    );
}

async function readData(tmpData, config, diagnostics) {
    const data = new Map();
    const inputs = new Set(Object.values(config.projections ?? {}).map((spec) => spec?.source));
    for (const name of (await readdir(tmpData)).sort()) {
        if (extname(name) !== '.json') continue;
        const table = basename(name, '.json');
        const raw = await readFile(join(tmpData, name), 'utf8');
        // Avoid creating a reviver context per field for ordinary small values.
        const rows = /\d{16}/.test(raw)
            ? JSON.parse(raw, (key, value, context) => {
                  if (
                      Number.isInteger(value) &&
                      !Number.isSafeInteger(value) &&
                      (!context?.source || /^-?\d+$/.test(context.source))
                  ) {
                      const path = join(config.dataRoutes?.[table] ?? config.dataOut ?? '', name);
                      diagnostics.push(unsafeIntegerIssue(context?.source ?? String(value), key || name, path));
                  }
                  return value;
              })
            : JSON.parse(raw);
        const factors = config.safeProducts?.[table];
        if (factors !== undefined) {
            if (
                !Array.isArray(rows) ||
                !Array.isArray(factors) ||
                factors.length < 2 ||
                factors.some((f) => typeof f !== 'string' || !f)
            ) {
                diagnostics.push(createDiagnostic('FORGE_LUBAN_PRODUCT', 'Invalid safeProducts rule for ' + table));
            } else
                for (const [i, row] of rows.entries()) {
                    const product = factors.reduce((value, field) => value * row[field], 1);
                    if (!Number.isSafeInteger(product) || factors.some((field) => !Number.isSafeInteger(row[field]))) {
                        diagnostics.push(
                            createDiagnostic(
                                'FORGE_LUBAN_PRODUCT',
                                `${table}[${row.id ?? i}].${factors.join(' * ')} exceeds safe integer range or has invalid factors`,
                                { file: name },
                            ),
                        );
                    }
                }
        }
        data.set(name, {
            raw,
            count: Array.isArray(rows) ? rows.length : 1,
            rows: inputs.has(table) ? rows : undefined,
        });
    }
    for (const table of Object.keys(config.safeProducts ?? {})) {
        if (!data.has(table + '.json'))
            diagnostics.push(createDiagnostic('FORGE_LUBAN_PRODUCT', 'Missing table for safeProducts: ' + table));
    }
    return data;
}

function projectTables(data, projections) {
    if (!projections || typeof projections !== 'object' || Array.isArray(projections))
        throw Error('Expected luban.projections to map output names to source tables and fields');
    const sources = new Set(data.keys());
    for (const [name, spec] of Object.entries(projections)) {
        if (!/^[\w-]+$/.test(name) || sources.has(name + '.json')) throw Error('Invalid or duplicate table: ' + name);
        if (typeof spec?.source !== 'string' || !spec.source) throw Error(`${name}: expected a source table name`);
        const input = spec.source + '.json';
        if (!sources.has(input)) throw Error(`${name}: missing source table ${input}`);
        try {
            const rows = projectLubanRows(data.get(input).rows, spec);
            data.set(name + '.json', { raw: JSON.stringify(rows), count: rows.length });
        } catch (error) {
            throw Error(`${name} from ${input}: ${error.message}`, { cause: error });
        }
    }
}

/** @param {{write?: boolean, stagedConf?: string, planOnly?:boolean}} [options] */
export async function compileLuban(root, lubanConfig, options = {}) {
    const { write = true, stagedConf, planOnly = false } = options;
    const diagnostics = [];
    if (!lubanConfig?.conf) {
        return { diagnostics, metrics: [] };
    }

    const sourceConf = resolve(root, lubanConfig.conf);
    const confPath = stagedConf ?? sourceConf;
    if (!(await fileExists(confPath))) {
        diagnostics.push(
            createDiagnostic('FORGE_LUBAN_CONF_MISSING', `Luban config not found: ${lubanConfig.conf}`, {
                root,
                file: confPath,
            }),
        );
        return { diagnostics, metrics: [] };
    }

    const dllPath = resolve(root, process.env.LUBAN_DLL ?? lubanConfig.dll ?? 'tools/luban/bin/Luban.dll');
    if (!(await fileExists(dllPath))) {
        diagnostics.push(
            createDiagnostic(
                'FORGE_LUBAN_BINARY_MISSING',
                `Luban.dll not found at ${toPosixPath(relative(root, dllPath))}`,
                {
                    root,
                    file: dllPath,
                    hint: 'Run "npm run forge -- luban-setup" to download Luban 5.1.0 and portable .NET 8.',
                },
            ),
        );
        return { diagnostics, metrics: [] };
    }

    const dotnetBin = await resolveDotnet8(root);
    if (!dotnetBin) {
        diagnostics.push(
            createDiagnostic('FORGE_LUBAN_DOTNET_MISSING', 'Luban requires .NET 8 runtime', {
                root,
                hint: 'Run "npm run forge -- luban-setup" to install portable .NET 8 into tools/luban/.dotnet.',
            }),
        );
        return { diagnostics, metrics: [] };
    }

    const workDir = await mkdtemp(join(tmpdir(), 'forge-luban-out-'));
    const tmpCode = join(workDir, 'code');
    const tmpData = join(workDir, 'data');
    await mkdir(tmpCode, { recursive: true });
    await mkdir(tmpData, { recursive: true });

    try {
        const target = lubanConfig.target ?? 'client';
        const codeTarget = lubanConfig.codeTarget ?? 'typescript-json';
        const dataTarget = lubanConfig.dataTarget ?? 'json';
        const run = await execProc(
            dotnetBin,
            [
                dllPath,
                '-t',
                target,
                '-c',
                codeTarget,
                '-d',
                dataTarget,
                '--strict',
                '--errorFormat',
                'json',
                '--conf',
                confPath,
                '-x',
                `outputCodeDir=${tmpCode}`,
                '-x',
                `outputDataDir=${tmpData}`,
            ],
            root,
        );

        const jsonMatch = [run.stderr, run.stdout]
            .map((output) => output.match(/\{\s*"version"\s*:\s*\d+[\s\S]*?\n\}/))
            .find(Boolean);
        const report = jsonMatch ? JSON.parse(jsonMatch[0]) : null;

        if (run.code !== 0 || report?.ok === false) {
            // 严格模式下 5.1 的 JSON 可能只给出退出码，具体表、主键和列在同次运行的 ERROR 记录中。
            const validation = [...(run.stdout + '\n' + run.stderr).matchAll(/\|ERROR\|(.+?)(?:\r?$)/gm)].map(
                ([, message]) => ({
                    message: message.replaceAll(dirname(confPath), dirname(sourceConf)),
                    file: message.match(/@([^@\n]+?\.xlsx)\b/i)?.[1],
                }),
            );
            const errs =
                report?.errors?.some((error) => error.code === 'error.cli.validation_fail') && validation.length
                    ? validation
                    : report?.errors?.length
                      ? report.errors
                      : [{ message: (run.stderr || run.stdout || 'Luban exited with non-zero code').trim() }];
            for (const err of errs) {
                const workbook = err.file?.replace(/^[^@/\\]+@/, '');
                const file = workbook ? resolve(dirname(confPath), workbook) : confPath;
                diagnostics.push(
                    createDiagnostic('FORGE_LUBAN_ERROR', err.message ?? JSON.stringify(err), {
                        root,
                        file: resolve(dirname(sourceConf), relative(dirname(confPath), file)),
                        line: typeof err.line === 'number' ? err.line : undefined,
                        hint: err.location ?? err.fieldPath,
                    }),
                );
            }
            return { diagnostics, metrics: [] };
        }

        const data = await readData(tmpData, lubanConfig, diagnostics);
        if (diagnostics.length) return { diagnostics, metrics: [] };
        if (lubanConfig.projections !== undefined) {
            try {
                projectTables(data, lubanConfig.projections);
            } catch (error) {
                diagnostics.push(
                    createDiagnostic('FORGE_LUBAN_PROJECTION', error.message, {
                        root,
                        file: resolve(root, 'forge.config.json'),
                    }),
                );
                return { diagnostics, metrics: [] };
            }
        }
        if (stagedConf && !planOnly) return { diagnostics, metrics: [] };

        const planned = [];
        const metrics = [];

        const codeEntries = await readdir(tmpCode);
        for (const name of codeEntries.sort()) {
            if (!name.endsWith('.ts')) continue;
            const raw = await readFile(join(tmpCode, name), 'utf8');
            const outRel = toPosixPath(join(lubanConfig.codeOut, name));
            const outAbs = resolve(root, outRel);
            const formatted = await formatWithPrettier(raw, outAbs);
            planned.push({ relPosix: outRel, absPath: outAbs, content: formatted, kind: 'typescript' });
        }

        for (const name of [...data.keys()].sort()) {
            const tableName = basename(name, '.json');
            const { raw, count } = data.get(name);
            data.delete(name);
            const routeDir = lubanConfig.dataRoutes?.[tableName] ?? lubanConfig.dataOut;
            const outRel = toPosixPath(join(routeDir, name));
            const outAbs = resolve(root, outRel);
            const formatted = await formatWithPrettier(raw, outAbs);
            planned.push({ relPosix: outRel, absPath: outAbs, content: formatted, kind: 'json' });
            metrics.push({
                table: tableName,
                out: outRel,
                rows: count,
                bytes: Buffer.byteLength(formatted, 'utf8'),
            });
        }

        const plan = await planLubanOutputs(root, lubanConfig, planned, !write && !planOnly);
        diagnostics.push(...plan.diagnostics);
        if (planOnly) return { diagnostics, metrics, plan };
        if (write && !diagnostics.length) await applyLubanOutputs(root, lubanConfig, plan);
        return { diagnostics, metrics };
    } finally {
        await rm(workDir, { recursive: true, force: true });
    }
}
