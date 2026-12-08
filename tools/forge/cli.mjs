#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { generateBundleAssetKeys } from './asset-keys.mjs';
import {
    CHANNEL_BUDGET_PROFILES,
    auditBuildOutput,
    auditForgeProject,
    readForgeProjectConfig,
} from './bundle-audit.mjs';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { compileLuban, setupLubanToolchain } from './luban.mjs';
import { createSourceWorkspace, mirrorMissingAliases } from './module-resolution.mjs';
import { auditSourceLimits } from './source-limits.mjs';
import { compileViewBindings } from './view-bindings.mjs';

const stringOption = { type: 'string' };
const switchOption = { type: 'boolean' };
const checkOptions = { check: switchOption };
const budgetKeys = ['mainMaxBytes', 'subpackageMaxBytes', 'sharedChunksMaxBytes', 'totalMaxBytes'];
const auditFlags = {
    channel: stringOption,
    buildDir: stringOption,
    ...Object.fromEntries(budgetKeys.map((key) => [key, stringOption])),
};
const commandOptions = {
    check: { ...auditFlags, fix: switchOption },
    explain: {},
    'ui-scaffold': {},
    config: checkOptions,
    luban: checkOptions,
    'luban-setup': {},
    table: { name: stringOption, key: stringOption, set: stringOption, value: stringOption, write: switchOption },
    audit: auditFlags,
    'bundle-report': auditFlags,
    'release-check': auditFlags,
    bind: checkOptions,
    'asset-keys': {
        bundleDir: stringOption,
        bundle: stringOption,
        const: stringOption,
        out: stringOption,
        stdout: switchOption,
    },
};
const allOptions = Object.assign({}, ...Object.values(commandOptions));

function validateSafeCodeOutPath(outPath, inputPath, root) {
    const normOut = toPosixPath(resolve(outPath));
    const normInput = inputPath ? toPosixPath(resolve(inputPath)) : null;
    const normRoot = toPosixPath(resolve(root));
    const ext = extname(normOut).toLowerCase();

    if (normInput && normOut === normInput) {
        return createDiagnostic(
            'FORGE_CLI_UNSAFE_OUT_PATH',
            `Refusing to overwrite input asset "${outPath}" with generated TypeScript output`,
            { root, file: outPath },
        );
    }
    if (ext === '.prefab' || ext === '.scene' || ext === '.meta' || ext === '.json') {
        return createDiagnostic(
            'FORGE_CLI_UNSAFE_OUT_PATH',
            `Generated code output "--out ${outPath}" must be a .ts/.mts/.js file, never ${ext}`,
            { root, file: outPath, hint: 'Specify a TypeScript path for the asset key registry.' },
        );
    }
    if (!/\.(?:[cm]?ts|[cm]?js)$/i.test(normOut)) {
        return createDiagnostic(
            'FORGE_CLI_UNSAFE_OUT_PATH',
            `Generated code output "--out ${outPath}" must end with .ts/.mts/.js`,
            { root, file: outPath },
        );
    }
    if (normOut.startsWith(`${normRoot}/project-settings/`) || normOut.startsWith(`${normRoot}/settings/`)) {
        return createDiagnostic(
            'FORGE_CLI_UNSAFE_OUT_PATH',
            `Refusing to write generated code inside protected settings directory "${outPath}"`,
            { root, file: outPath },
        );
    }
    return null;
}

export async function runForgeCli(argv = process.argv.slice(2), root = process.cwd()) {
    let parsed;
    try {
        parsed = parseArgs({ args: argv, options: allOptions, allowPositionals: true });
    } catch (error) {
        const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'check';
        return createCliReport(command, [createDiagnostic('FORGE_CLI_ARGS', error.message)]);
    }
    const {
        values: flags,
        positionals: [command = 'check', ...extra],
    } = parsed;
    if (!Object.hasOwn(commandOptions, command)) {
        return createCliReport(command, [
            createDiagnostic(
                'FORGE_CLI_UNKNOWN_COMMAND',
                `Unknown command "${command}". Supported: ${Object.keys(commandOptions).join(', ')}`,
            ),
        ]);
    }
    const invalidFlag = Object.keys(flags).find((key) => !Object.hasOwn(commandOptions[command], key));
    if (invalidFlag || (['explain', 'ui-scaffold'].includes(command) ? extra.length !== 1 : extra.length)) {
        const unexpected = invalidFlag ? '--' + invalidFlag : extra[0];
        return createCliReport(command, [
            createDiagnostic('FORGE_CLI_ARGS', `Unexpected argument "${unexpected}" for ${command}.`),
        ]);
    }
    const emptyFlag = Object.keys(flags).find(
        (key) => key !== 'value' && typeof flags[key] === 'string' && !flags[key].trim(),
    );
    if (emptyFlag) {
        return createCliReport(command, [
            createDiagnostic(
                emptyFlag === 'buildDir' ? 'FORGE_BUILD_DIR_INVALID' : 'FORGE_CLI_ARGS',
                `--${emptyFlag} requires a nonempty value.`,
            ),
        ]);
    }
    if (flags.channel !== undefined && !Object.hasOwn(CHANNEL_BUDGET_PROFILES, flags.channel)) {
        return createCliReport(command, [createDiagnostic('FORGE_CLI_ARGS', `Unknown --channel "${flags.channel}".`)]);
    }
    const budgetOverrides = {};
    for (const key of budgetKeys) {
        if (flags[key] === undefined) continue;
        const bytes = Number(flags[key]);
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
            return createCliReport(command, [
                createDiagnostic('FORGE_CLI_ARGS', `--${key} requires a nonnegative integer byte count.`),
            ]);
        }
        budgetOverrides[key] = bytes;
    }
    const auditOptions = { channel: flags.channel, buildDir: flags.buildDir, budgetOverrides };
    const project = await readForgeProjectConfig(root);

    if (command === 'luban-setup') {
        const info = await setupLubanToolchain(root);
        return createCliReport('luban-setup', [], {
            dotnetBin: toPosixPath(info.dotnetBin),
            lubanDll: toPosixPath(info.dllPath),
        });
    }

    if (command === 'config' || command === 'luban') {
        const luban = await compileLuban(root, project.luban, { write: !flags.check });
        return createCliReport(command, luban.diagnostics, {
            tables: luban.metrics,
        });
    }

    if (command === 'table') {
        const { tableCommand } = await import('./table.mjs');
        return tableCommand(root, project.luban, flags);
    }

    if (command === 'audit') {
        const result = await auditForgeProject(root, auditOptions);
        return createCliReport('audit', result.diagnostics, {
            checkedRoot: root,
            channel: result.channel,
            sourceFootprint: result.sourceFootprint,
            buildReport: result.buildReport,
        });
    }

    if (command === 'bundle-report' || command === 'release-check') {
        if (command === 'release-check' && (!flags.channel || !flags.buildDir))
            return createCliReport(command, [
                createDiagnostic(
                    'FORGE_RELEASE_INPUT_REQUIRED',
                    'Pass --channel and --buildDir pointing to a finished channel artifact.',
                ),
            ]);
        if (flags.buildDir) {
            const report = await auditBuildOutput(resolve(root, flags.buildDir), {
                root,
                channel: flags.channel ?? 'wechat',
                budgetOverrides: { ...project.budgetOverrides, ...budgetOverrides },
            });
            return createCliReport(command, report.diagnostics, report);
        }
        const result = await auditForgeProject(root, auditOptions);
        return createCliReport('bundle-report', result.diagnostics, {
            channel: result.channel,
            sourceFootprint: result.sourceFootprint,
        });
    }

    if (command === 'ui-scaffold') {
        const { scaffoldView } = await import('./ui-scaffold.mjs');
        return scaffoldView(root, project, extra[0]);
    }

    if (command === 'explain') {
        const result = await auditGameBindings(root, project.gameBindings, undefined, project.layout);
        const view = result.declarations.get(extra[0]);
        const issues = [...result.diagnostics];
        if (!view) issues.push(createDiagnostic('FORGE_VIEW_UNKNOWN', 'Unknown view ' + extra[0]));
        return createCliReport(command, issues, { view });
    }

    if (command === 'bind') {
        const result = await compileViewBindings(root, project.gameBindings, { write: !flags.check });
        return createCliReport(command, result.diagnostics, result.summary);
    }

    if (command === 'asset-keys') {
        const bundleDirArg = flags.bundleDir;
        const bundleNameArg = flags.bundle;
        if (!bundleDirArg || !bundleNameArg) {
            return createCliReport('asset-keys', [
                createDiagnostic(
                    'FORGE_CLI_ARGS',
                    'Usage: cli.mjs asset-keys --bundleDir <dir> --bundle <bundleName> [--const <Name>] [--out <file.ts>] [--stdout]',
                ),
            ]);
        }
        const bundleDir = resolve(root, bundleDirArg);
        const constName = flags.const ?? 'BundleAssets';
        const outPath = flags.out ? resolve(root, flags.out) : null;
        if (outPath) {
            const unsafeDiag = validateSafeCodeOutPath(outPath, bundleDir, root);
            if (unsafeDiag) {
                return createCliReport('asset-keys', [unsafeDiag]);
            }
        }
        const generated = await generateBundleAssetKeys(bundleDir, bundleNameArg, constName);
        const formattedSource = await formatWithPrettier(generated.source, outPath ?? resolve(root, `${constName}.ts`));
        if (outPath) {
            await mkdir(dirname(outPath), { recursive: true });
            await writeFile(outPath, formattedSource);
        }
        return createCliReport('asset-keys', [], {
            bundle: bundleNameArg,
            constName,
            count: generated.entries.length,
            entries: generated.entries,
            ...(flags.stdout ? { source: formattedSource } : {}),
        });
    }

    if (command === 'check') {
        if (flags.fix) {
            await mirrorMissingAliases(root);
            await compileViewBindings(root, project.gameBindings, { write: true });
        }
        const workspace = createSourceWorkspace();
        const diagnostics = [];
        const result = await auditForgeProject(root, { ...auditOptions, workspace });
        diagnostics.push(...result.diagnostics);

        const plugin = project.extension
            ? await import(pathToFileURL(resolve(root, project.extension)).href)
            : undefined;
        const [luban, ui, limits, extra] = await Promise.all([
            compileLuban(root, project.luban, { write: false }),
            auditGameBindings(root, project.gameBindings, workspace, project.layout),
            auditSourceLimits(root, workspace),
            plugin?.check?.(root),
        ]);
        diagnostics.push(...luban.diagnostics, ...ui.diagnostics, ...limits, ...(extra?.diagnostics ?? []));
        return createCliReport('check', diagnostics, {
            ...extra?.summary,
            auditOk: result.ok,
            channel: result.channel,
            lubanTables: luban.metrics,
            ui: ui.metrics,
        });
    }

    throw Error('Missing Forge command implementation for ' + command);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runForgeCli()
        .then((report) => {
            process.stdout.write(JSON.stringify(report, null, 2) + '\n');
            process.exitCode = report.ok ? 0 : 1;
        })
        .catch((error) => {
            const fallback = createCliReport('fatal', [
                createDiagnostic(error.code ?? 'FORGE_CLI_FATAL', error.message ?? String(error)),
            ]);
            process.stdout.write(JSON.stringify(fallback, null, 2) + '\n');
            process.exitCode = 1;
        });
}
