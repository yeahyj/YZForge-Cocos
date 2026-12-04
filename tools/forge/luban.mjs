import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { createClient } from './mcp.mjs';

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

async function resolveDotnet8(root) {
    const localBin = resolve(root, 'tools/luban/.dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
    if (await fileExists(localBin)) return localBin;

    const probe = await execProc('dotnet', ['--list-runtimes'], root);
    if (probe.code === 0 && /Microsoft\.NETCore\.App (?:8|9|1\d)\./.test(probe.stdout)) {
        return 'dotnet';
    }
    return null;
}

export async function setupLubanToolchain(root = process.cwd()) {
    const lubanRoot = resolve(root, 'tools/luban');
    const binDir = resolve(lubanRoot, 'bin');
    const dotnetDir = resolve(lubanRoot, '.dotnet');
    await mkdir(lubanRoot, { recursive: true });

    let dllPath = resolve(binDir, 'Luban.dll');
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
            await rm(binDir, { recursive: true, force: true });
            await cp(join(tmpRepo, 'Tools/Luban'), binDir, { recursive: true });
        } finally {
            await rm(tmpRepo, { recursive: true, force: true });
        }
    }

    let dotnetBin = await resolveDotnet8(root);
    if (!dotnetBin) {
        await mkdir(dotnetDir, { recursive: true });
        if (process.platform === 'win32') {
            const scriptPath = join(tmpdir(), 'forge-dotnet-install.ps1');
            const res = await fetch('https://dot.net/v1/dotnet-install.ps1');
            if (!res.ok) throw new Error(`Failed downloading dotnet-install.ps1: HTTP ${res.status}`);
            await writeFile(scriptPath, await res.text(), 'utf8');
            const install = await execProc(
                'pwsh',
                [
                    '-NoProfile',
                    '-ExecutionPolicy',
                    'Bypass',
                    '-File',
                    scriptPath,
                    '-Channel',
                    '8.0',
                    '-Runtime',
                    'dotnet',
                    '-InstallDir',
                    dotnetDir,
                    '-NoPath',
                ],
                root,
            );
            if (install.code !== 0) throw new Error(`dotnet-install failed: ${install.stderr || install.stdout}`);
        } else {
            const scriptPath = join(tmpdir(), 'forge-dotnet-install.sh');
            const res = await fetch('https://dot.net/v1/dotnet-install.sh');
            if (!res.ok) throw new Error(`Failed downloading dotnet-install.sh: HTTP ${res.status}`);
            await writeFile(scriptPath, await res.text(), { mode: 0o755 });
            const install = await execProc(
                'bash',
                [scriptPath, '--channel', '8.0', '--runtime', 'dotnet', '--install-dir', dotnetDir, '--no-path'],
                root,
            );
            if (install.code !== 0) throw new Error(`dotnet-install failed: ${install.stderr || install.stdout}`);
        }
        dotnetBin = await resolveDotnet8(root);
    }

    dllPath = resolve(binDir, 'Luban.dll');
    return { dotnetBin, dllPath };
}

function deterministicMeta(relPosix, kind) {
    const hex = createHash('sha256').update(`yzforge-luban:${relPosix}`).digest('hex').slice(0, 32);
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    if (kind === 'typescript') {
        return {
            ver: '4.0.24',
            importer: 'typescript',
            imported: true,
            uuid,
            files: [],
            subMetas: {},
            userData: {},
        };
    }
    return {
        ver: '2.0.1',
        importer: 'json',
        imported: true,
        uuid,
        files: ['.json'],
        subMetas: {},
        userData: {},
    };
}

async function syncAssetFiles(root, writes) {
    if (writes.length === 0) return;
    const toCreate = writes.filter((w) => w.isNew);
    const toUpdate = writes.filter((w) => !w.isNew);

    for (const item of toUpdate) {
        await mkdir(dirname(item.absPath), { recursive: true });
        await writeFile(item.absPath, item.content, 'utf8');
    }

    let mcpSynced = false;
    try {
        const client = createClient(root);
        if (toCreate.length > 0) {
            // Ensure parent directories exist in AssetDB first
            const code = `
                for (const item of env.args.files) {
                    await Editor.Message.request('asset-db', 'create-asset', item.dbUrl, item.content);
                }
                return true;
            `;
            await client.call('execute_javascript', {
                context: 'editor',
                code: `async function run(env) { ${code} }`,
                args: {
                    files: toCreate.map((w) => ({ dbUrl: `db://${w.relPosix}`, content: w.content })),
                },
            });
        }
        if (toUpdate.length > 0) {
            const refreshCode = `
                for (const url of env.args.urls) {
                    await Editor.Message.request('asset-db', 'refresh-asset', url);
                }
                return true;
            `;
            await client.call('execute_javascript', {
                context: 'editor',
                code: `async function run(env) { ${refreshCode} }`,
                args: { urls: toUpdate.map((w) => `db://${w.relPosix}`) },
            });
        }
        mcpSynced = true;
    } catch {
        // Creator MCP is offline; fall back to direct file + deterministic .meta creation below.
    }

    if (!mcpSynced && toCreate.length > 0) {
        for (const item of toCreate) {
            await mkdir(dirname(item.absPath), { recursive: true });
            await writeFile(item.absPath, item.content, 'utf8');
            const metaPath = `${item.absPath}.meta`;
            if (!(await fileExists(metaPath))) {
                const meta = deterministicMeta(item.relPosix, item.kind);
                await writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
            }
        }
    }
}

export async function compileLuban(root, lubanConfig, { write = true, stagedConf } = {}) {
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
            createDiagnostic('FORGE_LUBAN_DOTNET_MISSING', 'Luban requires .NET 8+ runtime', {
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
            const errs = report?.errors?.length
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

        if (stagedConf) return { diagnostics, metrics: [] };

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

        const dataEntries = await readdir(tmpData);
        for (const name of dataEntries.sort()) {
            if (extname(name) !== '.json') continue;
            const tableName = basename(name, '.json');
            const raw = await readFile(join(tmpData, name), 'utf8');
            const parsedRows = JSON.parse(raw);
            const routeDir = lubanConfig.dataRoutes?.[tableName] ?? lubanConfig.dataOut;
            const outRel = toPosixPath(join(routeDir, name));
            const outAbs = resolve(root, outRel);
            const formatted = await formatWithPrettier(raw, outAbs);
            planned.push({ relPosix: outRel, absPath: outAbs, content: formatted, kind: 'json' });
            metrics.push({
                table: tableName,
                out: outRel,
                rows: Array.isArray(parsedRows) ? parsedRows.length : 1,
                bytes: Buffer.byteLength(formatted, 'utf8'),
            });
        }

        const writes = [];
        for (const item of planned) {
            const existing = await readFile(item.absPath, 'utf8').catch((e) =>
                e.code === 'ENOENT' ? null : Promise.reject(e),
            );
            if (existing !== null && existing.replaceAll('\r\n', '\n') === item.content) {
                continue;
            }
            if (!write) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_LUBAN_STALE',
                        `Luban output "${item.relPosix}" is missing or out of date with "${lubanConfig.conf}"`,
                        {
                            root,
                            file: item.absPath,
                            hint: 'Run "npm run generate" (or "npm run forge -- config") to regenerate Luban outputs.',
                        },
                    ),
                );
            } else {
                writes.push({ ...item, isNew: existing === null });
            }
        }

        if (write && writes.length > 0) {
            await syncAssetFiles(root, writes);
        }

        return { diagnostics, metrics };
    } finally {
        await rm(workDir, { recursive: true, force: true });
    }
}
