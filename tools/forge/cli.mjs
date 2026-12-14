#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CHANNEL_BUDGET_PROFILES, auditBuildOutput } from './build-output-audit.mjs';
import { readForgeProjectConfig } from './project-files.mjs';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';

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
    doctor: { editor: switchOption },
    impact: {},
    context: {},
    capabilities: {},
    fix: { write: switchOption, 'dry-run': switchOption },
    symbols: {},
    plan: {},
    examples: {},
    api: {},
    validate: { changed: switchOption, 'dry-run': switchOption },
    diagnose: {},
    create: { template: stringOption, 'dry-run': switchOption },
    upgrade: { recover: switchOption, write: switchOption, 'dry-run': switchOption },
    version: {},
    test: { 'dry-run': switchOption },
    inspect: { url: stringOption, file: stringOption },
    replay: { url: stringOption, screenshots: stringOption },
    fuzz: {
        seed: stringOption,
        rounds: stringOption,
        recipe: stringOption,
        url: stringOption,
        'dry-run': switchOption,
    },
    explain: { context: switchOption },
    new: {
        fields: stringOption,
        layer: stringOption,
        empty: switchOption,
        'dry-run': switchOption,
        write: switchOption,
    },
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
const allOptions = Object.assign({ help: switchOption }, ...Object.values(commandOptions));

const usage = {
    check: '检查架构、分包、表和绑定。--fix 补全映射并更新绑定',
    doctor: '检查项目环境，可加 --editor 检查 Creator 连接',
    impact: '传入符号、文件或视图 ID，分析影响范围',
    context: '查看工程分包、入口、回放或指定目标的实现与验证入口',
    capabilities: '列出当前工程实际拥有的套件、工具和接入条件',
    fix: '预览安全修复，--write 应用无冲突的变更',
    symbols: '按名称查询声明与引用',
    plan: '传入目标，生成只读修改和验证计划',
    examples: '按符号查询实际用例',
    api: '列出公开入口，或传入入口或符号查询契约',
    validate: '验证整个工程，--changed 按 Git 改动选择检查，--dry-run 预览',
    diagnose: '聚合环境与工程诊断',
    create: 'create <项目名或路径> [--template blank|orchard|puzzle|courier] 创建独立工程，单个名称在仓库同级创建，--dry-run 只预览',
    upgrade: 'upgrade <目标工程> 比较模板锁定的框架文件，--write 仅应用无冲突的升级，--recover 预览恢复中断的升级',
    version: '查询框架版本与工程锁定版本',
    test: '传入文件或视图 ID，运行关联测试。--dry-run 只列出计划',
    inspect: '读取运行中的预览状态，可传 --url 指定预览地址，或用 --file 离线分析诊断包',
    replay: '传入场景 JSON 文件，在 --url 回放。--screenshots 指定截图目录',
    fuzz: '在独立浏览器按种子组合测试动作，--seed 42 --rounds 10，--recipe 指定动作集，--dry-run 预演',
    explain: '列出视图或传入 viewId 查看入口、脚本、绑定、Prefab、表和测试。--context 展开上下文',
    new: 'new <popup|page|slice|store|gameplay|table> <domain>.<name> 预览改动。可选 --empty 清空示例逻辑，--layer popup 选择切片层级，new table 可用 --fields name:string,score:int，--write 在 Creator 中创建',
    'ui-scaffold': '传入 viewId，在 Creator 中创建根 Prefab 和绑定',
    config: '生成 Luban 表和类型。--check 只校验',
    luban: 'config 的别名',
    'luban-setup': '准备 Luban 和 .NET 8',
    table: '列出工作簿。--name <表名> --key <主键> 查询，--set <字段> --value <值> 预览，--write 保存',
    audit: '检查分包、依赖和源码大小',
    'bundle-report': '查看源码或构建产物的分包报告',
    'release-check': '传入 --channel 和 --buildDir 验收成品包',
    bind: '生成预制体绑定。--check 只校验',
    'asset-keys': '传入 --bundleDir 和 --bundle 生成资源键，--stdout 查看源码，--out 写入文件',
};

function helpReport(command) {
    const names = command ? [command] : Object.keys(commandOptions);
    const commands = Object.fromEntries(
        names.map((name) => [
            name,
            {
                description: usage[name],
                options: Object.fromEntries(
                    Object.entries(commandOptions[name]).map(([flag, spec]) => ['--' + flag, spec.type]),
                ),
            },
        ]),
    );
    return createCliReport('help', [], { commands, channels: Object.keys(CHANNEL_BUDGET_PROFILES) });
}

function validateSafeCodeOutPath(outPath, inputPath, root) {
    const normOut = toPosixPath(resolve(outPath));
    const normInput = inputPath ? toPosixPath(resolve(inputPath)) : null;
    const local = toPosixPath(relative(root, outPath));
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
    if (isAbsolute(local) || /^(?:\.\.|project-settings|settings)\//i.test(local)) {
        return createDiagnostic(
            'FORGE_CLI_UNSAFE_OUT_PATH',
            `Expected a project file outside protected settings directories, got "${outPath}"`,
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
    if (flags.help) return helpReport(parsed.positionals[0]);
    const invalidFlag = Object.keys(flags).find((key) => !Object.hasOwn(commandOptions[command], key));
    const required =
        {
            new: 2,
            create: 1,
            upgrade: 1,
            symbols: 1,
            plan: 1,
            examples: 1,
            'ui-scaffold': 1,
            impact: 1,
            test: 1,
            replay: 1,
            explain: flags.context ? 1 : 0,
        }[command] ?? 0;
    const maximum = ['explain', 'api', 'context'].includes(command) ? 1 : required;
    if (invalidFlag || extra.length > maximum) {
        const unexpected = invalidFlag ? '--' + invalidFlag : extra.at(-1);
        return createCliReport(command, [
            createDiagnostic('FORGE_CLI_ARGS', `Unexpected argument "${unexpected}" for ${command}.`),
        ]);
    }
    if (extra.length < required || extra.some((arg) => !arg.trim())) {
        return createCliReport(command, [
            createDiagnostic('FORGE_CLI_ARGS', 'Missing argument for ' + command, { hint: usage[command] }),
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

    if (['create', 'upgrade', 'version'].includes(command)) {
        const { projectCommand } = await import('./projects.mjs');
        return projectCommand(root, command, extra[0], flags);
    }
    if (flags.write && flags['dry-run'])
        return createCliReport(command, [createDiagnostic('FORGE_CLI_ARGS', 'Choose either --dry-run or --write.')]);
    if (command === 'new' && extra[0] === 'table') {
        const { createTable } = await import('./new-table.mjs');
        return createTable(root, project, extra[1], flags);
    }
    if (command === 'new' && flags.fields !== undefined)
        return createCliReport(command, [createDiagnostic('FORGE_CLI_ARGS', 'Only new table accepts --fields.')]);
    if (command === 'new') {
        const { generateFeature } = await import('./new-feature.mjs');
        return generateFeature(root, project, extra, flags);
    }
    if (
        flags.context ||
        [
            'doctor',
            'impact',
            'test',
            'inspect',
            'replay',
            'fuzz',
            'context',
            'capabilities',
            'fix',
            'symbols',
            'plan',
            'examples',
            'api',
            'validate',
            'diagnose',
        ].includes(command)
    ) {
        const { runDeveloperCommand } = await import('./developer.mjs');
        return runDeveloperCommand(root, project, command, extra, flags);
    }

    if (command === 'luban-setup') {
        const { setupLubanToolchain } = await import('./luban.mjs');
        const info = await setupLubanToolchain(root);
        return createCliReport('luban-setup', [], {
            dotnetBin: toPosixPath(info.dotnetBin),
            lubanDll: toPosixPath(info.dllPath),
        });
    }

    if (command === 'config' || command === 'luban') {
        const { compileLuban } = await import('./luban.mjs');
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
        const { auditForgeProject } = await import('./bundle-audit.mjs');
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
        const { auditForgeProject } = await import('./bundle-audit.mjs');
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
        const { auditGameBindings } = await import('./game-bindings.mjs');
        const result = await auditGameBindings(root, project.gameBindings, undefined, project.layout);
        const views = [...result.declarations.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
        if (!extra.length) return createCliReport(command, result.diagnostics, { views });
        const view = result.declarations.get(extra[0]);
        const issues = [...result.diagnostics];
        if (!view)
            issues.push(
                createDiagnostic('FORGE_VIEW_UNKNOWN', 'Unknown view ' + extra[0], {
                    hint: 'Available views: ' + views.map((view) => view.id).join(', '),
                }),
            );
        return createCliReport(command, issues, { view });
    }

    if (command === 'bind') {
        const { compileViewBindings } = await import('./view-bindings.mjs');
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
        const { generateBundleAssetKeys } = await import('./asset-keys.mjs');
        const { formatWithPrettier } = await import('./format.mjs');
        let generated;
        try {
            generated = await generateBundleAssetKeys(bundleDir, bundleNameArg, constName);
        } catch (error) {
            return createCliReport(command, [
                createDiagnostic(error.code ?? 'FORGE_ASSET_KEYS_FAILED', error.message, { root, file: bundleDir }),
            ]);
        }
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
        const { auditForgeProject } = await import('./bundle-audit.mjs');
        const { createSourceWorkspace } = await import('./module-resolution.mjs');
        const { compileViewBindings } = await import('./view-bindings.mjs');
        const { compileLuban } = await import('./luban.mjs');
        const { auditGameBindings } = await import('./game-bindings.mjs');
        const { auditSourceLimits } = await import('./source-limits.mjs');
        const diagnostics = [];
        if (flags.fix) {
            const { fixProject } = await import('./project-fix.mjs');
            const aliases = await fixProject(root, project, { write: true }, diagnostics, { aliasesOnly: true });
            if (diagnostics.length) return createCliReport(command, diagnostics, aliases);
            const fixed = await compileViewBindings(root, project.gameBindings, { write: true });
            if (fixed.diagnostics.some((issue) => issue.severity === 'error'))
                return createCliReport(command, fixed.diagnostics, fixed.summary);
        }
        const workspace = createSourceWorkspace();
        const plugin = project.extension
            ? await import(pathToFileURL(resolve(root, project.extension)).href)
            : undefined;
        const [result, luban, ui, limits, extra] = await Promise.all([
            auditForgeProject(root, { ...auditOptions, workspace }),
            compileLuban(root, project.luban, { write: false }),
            auditGameBindings(root, project.gameBindings, workspace, project.layout),
            auditSourceLimits(root, workspace),
            plugin?.check?.(root),
        ]);
        diagnostics.push(
            ...result.diagnostics,
            ...luban.diagnostics,
            ...ui.diagnostics,
            ...limits,
            ...(extra?.diagnostics ?? []),
        );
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
