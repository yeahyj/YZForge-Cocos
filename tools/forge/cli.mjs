#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCreator388RoundtripSuite, validateBlueprint } from './blueprint.mjs';
import { auditBuildOutput, auditForgeProject, readForgeProjectConfig } from './bundle-audit.mjs';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { compileLuban, setupLubanToolchain } from './luban.mjs';
import {
    generateBindingClassSource,
    generateBundleAssetKeys,
    parsePrefabBindings,
    scanAssetMetadata,
} from './prefab-parser.mjs';
import { checkProjectArtifacts, projectExtension } from './project-artifacts.mjs';
import { auditSourceLimits } from './source-limits.mjs';
import { compileViewBindings } from './view-bindings.mjs';

function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--')) {
            const key = arg.slice(2);
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('--')) {
                flags[key] = next;
                i++;
            } else {
                flags[key] = true;
            }
        } else {
            positional.push(arg);
        }
    }
    return { command: positional[0] ?? 'check', positional: positional.slice(1), flags };
}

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
            { root, file: outPath, hint: 'Specify a TypeScript path such as assets/code/.../MyPopupBinding.ts.' },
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
    const { command, flags } = parseArgs(argv);
    const project = await readForgeProjectConfig(root);
    if (flags.buildDir !== undefined && (typeof flags.buildDir !== 'string' || !flags.buildDir.trim())) {
        return createCliReport(command, [
            createDiagnostic('FORGE_BUILD_DIR_INVALID', '--buildDir requires a directory path.'),
        ]);
    }

    const parseAuditOptions = () => {
        const budgetOverrides = {};
        if (typeof flags.mainMaxBytes === 'string') budgetOverrides.mainMaxBytes = Number(flags.mainMaxBytes);
        if (typeof flags.subpackageMaxBytes === 'string') {
            budgetOverrides.subpackageMaxBytes = Number(flags.subpackageMaxBytes);
        }
        if (typeof flags.sharedChunksMaxBytes === 'string') {
            budgetOverrides.sharedChunksMaxBytes = Number(flags.sharedChunksMaxBytes);
        }
        if (typeof flags.totalMaxBytes === 'string') budgetOverrides.totalMaxBytes = Number(flags.totalMaxBytes);
        return {
            channel: typeof flags.channel === 'string' ? flags.channel : undefined,
            buildDir: typeof flags.buildDir === 'string' ? flags.buildDir : undefined,
            budgetOverrides,
        };
    };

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
        const audit = await auditForgeProject(root, parseAuditOptions());
        return createCliReport('audit', audit.diagnostics, {
            checkedRoot: root,
            channel: audit.channel,
            sourceFootprint: audit.sourceFootprint,
            buildReport: audit.buildReport,
        });
    }

    if (command === 'bundle-report' || command === 'release-check') {
        const opts = parseAuditOptions();
        if (command === 'release-check' && (!opts.channel || !opts.buildDir))
            return createCliReport(command, [
                createDiagnostic(
                    'FORGE_RELEASE_INPUT_REQUIRED',
                    'Pass --channel and --buildDir pointing to a finished channel artifact.',
                ),
            ]);
        if (opts.buildDir) {
            const report = await auditBuildOutput(resolve(root, opts.buildDir), {
                root,
                channel: opts.channel ?? 'wechat',
                budgetOverrides: { ...project.budgetOverrides, ...opts.budgetOverrides },
            });
            return createCliReport(command, report.diagnostics, report);
        }
        const audit = await auditForgeProject(root, opts);
        return createCliReport('bundle-report', audit.diagnostics, {
            channel: audit.channel,
            sourceFootprint: audit.sourceFootprint,
        });
    }

    if (command === 'bind' && !flags.prefab && project.gameBindings?.schema) {
        const result = await compileViewBindings(root, project.gameBindings, { write: !flags.check });
        return createCliReport('bind', result.diagnostics, result.summary);
    }
    if (command === 'bind' && !flags.prefab && project.bindings?.length) {
        const diagnostics = [];
        let fields = 0;
        for (const binding of project.bindings) {
            const report = await runForgeCli(
                ['bind', '--prefab', binding.prefab, '--class', binding.class, '--out', binding.out],
                root,
            );
            diagnostics.push(...report.diagnostics);
            fields += report.summary.fieldCount ?? 0;
        }
        return createCliReport('bind', diagnostics, { prefabs: project.bindings.length, fields });
    }
    if (command === 'bind') {
        const prefabArg = flags.prefab;
        if (typeof prefabArg !== 'string') {
            return createCliReport('bind', [
                createDiagnostic(
                    'FORGE_CLI_ARGS',
                    'Usage: cli.mjs bind --prefab <path> [--class <Name>] [--out <file.ts>] [--stdout]',
                ),
            ]);
        }
        const prefabPath = resolve(root, prefabArg);
        const outPath = typeof flags.out === 'string' ? resolve(root, flags.out) : null;
        if (outPath) {
            const unsafeDiag = validateSafeCodeOutPath(outPath, prefabPath, root);
            if (unsafeDiag) {
                return createCliReport('bind', [unsafeDiag]);
            }
        }
        const metaIndex = await scanAssetMetadata(resolve(root, 'assets'));
        const parsed = await parsePrefabBindings(prefabPath, { root, metaIndex });
        const className = typeof flags.class === 'string' ? flags.class : `${parsed.prefabName}Binding`;
        let source = null;
        if (!parsed.diagnostics.some((d) => d.severity === 'error')) {
            source = await formatWithPrettier(
                generateBindingClassSource({ className, fields: parsed.fields, outPath }),
                outPath ?? resolve(root, `${className}.ts`),
            );
            if (outPath) {
                await mkdir(dirname(outPath), { recursive: true });
                await writeFile(outPath, source);
            }
        }
        return createCliReport('bind', parsed.diagnostics, {
            prefabName: parsed.prefabName,
            className,
            fieldCount: parsed.fields.length,
            fields: parsed.fields.map((f) => ({
                prop: f.propName,
                path: f.nodePath,
                type: f.componentType,
                tsType: f.tsType ?? 'TNode',
            })),
            ...(flags.stdout ? { source } : {}),
        });
    }

    if (command === 'asset-keys') {
        const bundleDirArg = flags.bundleDir;
        const bundleNameArg = flags.bundle;
        if (typeof bundleDirArg !== 'string' || typeof bundleNameArg !== 'string') {
            return createCliReport('asset-keys', [
                createDiagnostic(
                    'FORGE_CLI_ARGS',
                    'Usage: cli.mjs asset-keys --bundleDir <dir> --bundle <bundleName> [--const <Name>] [--out <file.ts>] [--stdout]',
                ),
            ]);
        }
        const bundleDir = resolve(root, bundleDirArg);
        const constName = typeof flags.const === 'string' ? flags.const : 'BundleAssets';
        const outPath = typeof flags.out === 'string' ? resolve(root, flags.out) : null;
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

    if (command === 'blueprint-validate') {
        const bpArg = flags.file;
        if (typeof bpArg !== 'string') {
            return createCliReport('blueprint-validate', [
                createDiagnostic('FORGE_CLI_ARGS', 'Usage: cli.mjs blueprint-validate --file <path.ui.json>'),
            ]);
        }
        const bpPath = resolve(root, bpArg);
        const raw = JSON.parse(await readFile(bpPath, 'utf8'));
        const res = validateBlueprint(raw, { root, file: bpPath });
        return createCliReport('blueprint-validate', res.diagnostics, {
            name: raw.name ?? null,
            valid: res.valid,
        });
    }

    if (command === 'blueprint-roundtrip') {
        const explicitWorkDir = typeof flags.workDir === 'string' ? resolve(root, flags.workDir) : null;
        const parentTempDir = explicitWorkDir ?? (await mkdtemp(join(tmpdir(), 'forge-roundtrip-parent-')));
        const cleanupParent = explicitWorkDir === null;
        try {
            const suite = await runCreator388RoundtripSuite(parentTempDir, {
                projectRoot: root,
                keepArtifacts: flags.keep === true,
            });
            const diags = [...suite.diagnostics];
            if (!suite.ok) {
                diags.push(
                    createDiagnostic('FORGE_ROUNDTRIP_FAILED', 'One or more blueprint roundtrip checks failed', {
                        hint: JSON.stringify(suite.checks),
                    }),
                );
            }
            return createCliReport('blueprint-roundtrip', diags, {
                mode: 'offline-schema',
                workDir: suite.workDir,
                checks: suite.checks,
                hostFields: suite.hostFields,
                variantFields: suite.variantFields,
            });
        } catch (err) {
            return createCliReport('blueprint-roundtrip', [
                createDiagnostic(err.code ?? 'FORGE_CLI_UNSAFE_WORKDIR', err.message ?? String(err), { root }),
            ]);
        } finally {
            if (cleanupParent) {
                await rm(parentTempDir, { recursive: true, force: true });
            }
        }
    }

    if (command === 'creator-roundtrip') {
        const { runLiveCreatorRoundtrip } = await import('./creator-roundtrip.mjs');
        try {
            const report = await runLiveCreatorRoundtrip(root, flags.project);
            return createCliReport('creator-roundtrip', report.diagnostics, report.summary);
        } catch (error) {
            return createCliReport('creator-roundtrip', [
                createDiagnostic(error.code ?? 'FORGE_CREATOR_ROUNDTRIP_FAILED', error.message, { root }),
            ]);
        }
    }

    if (command === 'check') {
        const diagnostics = [];
        const audit = await auditForgeProject(root, parseAuditOptions());
        diagnostics.push(...audit.diagnostics);

        const plugin = await projectExtension(root, project);
        const [luban, specific, outputs, limits] = await Promise.all([
            compileLuban(root, project.luban, { write: false }),
            plugin?.check
                ? plugin.check(root)
                : project.gameBindings
                  ? auditGameBindings(root, project.gameBindings).then((ui) => ({
                        diagnostics: ui.diagnostics,
                        summary: { ui: ui.metrics },
                    }))
                  : undefined,
            checkProjectArtifacts(root, project, runForgeCli),
            auditSourceLimits(root),
        ]);
        diagnostics.push(...luban.diagnostics, ...outputs, ...limits, ...(specific?.diagnostics ?? []));
        return createCliReport('check', diagnostics, {
            auditOk: audit.ok,
            channel: audit.channel,
            lubanTables: luban.metrics,
            ...(specific?.summary ?? {}),
            bindings: project.bindings?.length ?? 0,
        });
    }

    return createCliReport(command, [
        createDiagnostic(
            'FORGE_CLI_UNKNOWN_COMMAND',
            `Unknown command "${command}". Supported: check, config, luban, luban-setup, table, audit, bundle-report, release-check, bind, asset-keys, blueprint-validate, blueprint-roundtrip, creator-roundtrip`,
        ),
    ]);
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
