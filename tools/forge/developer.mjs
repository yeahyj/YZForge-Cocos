import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import ts from 'typescript';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { resolveDotnet8 } from './luban.mjs';
import { createClient } from './mcp.mjs';
import { sourceGraph } from './source-graph.mjs';
import { symbolCatalog } from './symbol-catalog.mjs';
import { readProjectAliases } from './module-resolution.mjs';
import { walkFiles } from './project-files.mjs';

const local = (root, file) => toPosixPath(relative(root, file));
const exists = async (file) =>
    stat(file).then(
        (info) => info.isFile(),
        () => false,
    );
const unique = (items) => [...new Set(items)].sort();

async function doctor(root, project, flags, diagnostics) {
    const [major, minor] = process.versions.node.split('.').map(Number);
    const checks = [];
    const check = (name, ok, hint) => {
        checks.push({ name, ok });
        if (!ok) diagnostics.push(createDiagnostic('FORGE_DOCTOR_' + name, 'Missing or unsupported ' + name, { hint }));
    };
    check('NODE', major >= 24 || (major === 22 && minor >= 13), 'Install Node ^22.13.0 or >=24.');
    const missing = [];
    for (const file of [
        'temp/tsconfig.cocos.json',
        ...['cc', 'cc.env', 'cc.custom-macro', 'jsb'].map((name) => 'temp/declarations/' + name + '.d.ts'),
    ])
        if (!(await exists(resolve(root, file)))) missing.push(file);
    check('CREATOR_TYPES', !missing.length, 'Open the project in Creator 3.8.8 to generate ' + missing.join(', '));
    check('DOTNET', !!(await resolveDotnet8(root)), 'npm run luban:setup');
    check(
        'LUBAN',
        await exists(resolve(root, process.env.LUBAN_DLL ?? project.luban?.dll ?? 'tools/luban/bin/Luban.dll')),
        'npm run luban:setup',
    );
    const before = diagnostics.length;
    const { importMap } = await readProjectAliases(root, diagnostics);
    checks.push({ name: 'ALIASES', ok: before === diagnostics.length });
    if (flags.editor) {
        try {
            await createClient(root).call('get_project_info');
            check('EDITOR', true);
        } catch (error) {
            check('EDITOR', false, error.message);
        }
    }
    const schema = project.luban?.codeOut && resolve(root, project.luban.codeOut, 'schema.ts');
    const scripts = (await walkFiles(resolve(root, 'assets'), '.ts')).filter(
        (file) => !file.endsWith('.d.ts') && file !== schema,
    );
    const large = [];
    for (const file of scripts) {
        const lines = (await readFile(file, 'utf8')).trimEnd().split('\n').length;
        if (lines >= 400) large.push({ file: local(root, file), lines });
    }
    return {
        node: process.versions.node,
        checks,
        aliases: Object.keys(importMap).length,
        scripts: scripts.length,
        nearLimit: large.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file, 'en')),
    };
}

export function resolveSubject(query, files, views) {
    const key = toPosixPath(query).replace(/^\.\//, '').toLowerCase();
    const candidates = views.filter(
        (view) => view.id.toLowerCase().startsWith(key + '-') || view.id.toLowerCase().startsWith(key + '.'),
    );
    const exact = views.find((view) => view.id.toLowerCase() === key);
    if (exact) return { view: exact, file: exact.source };
    const matches = files.filter((file) =>
        [file, file.replace(/\.ts$/, '')].some((path) => path.toLowerCase() === key),
    );
    if (matches.length === 1) return { file: matches[0] };
    const named = files.filter((file) =>
        [basename(file), basename(file, '.ts')].some((name) => name.toLowerCase() === key),
    );
    if (named.length + candidates.length === 1) {
        if (named.length) return { file: named[0] };
        return { view: candidates[0], file: candidates[0].source };
    }
    return { choices: unique([...named, ...(candidates.length ? candidates : views).map((v) => v.id)]) };
}

function closure(start, edges, entries) {
    const found = new Set([start]);
    for (const key of found) {
        // A view importing its context from ModuleEntry must not pull in every other registered view.
        if (key !== start && entries.has(key)) continue;
        for (const next of edges.get(key) ?? []) found.add(next);
    }
    return found;
}

function sourceLandmarks(tree, source) {
    const lines = source.split('\n');
    const positions = new Set();
    function visit(node) {
        if (positions.size >= 20) return;
        if (
            ((ts.isClassDeclaration(node) ||
                ts.isFunctionDeclaration(node) ||
                ts.isInterfaceDeclaration(node) ||
                ts.isTypeAliasDeclaration(node) ||
                ts.isEnumDeclaration(node)) &&
                node.name) ||
            (ts.isVariableStatement(node) && ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) ||
            ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) &&
                ['onBind', 'onReady', 'onMount', 'prepare'].includes(node.name.text)) ||
            (ts.isCallExpression(node) && ['definePage', 'definePopup'].includes(node.expression.getText())) ||
            (ts.isNewExpression(node) && node.expression.getText().endsWith('ViewModel'))
        ) {
            positions.add(tree.getLineAndCharacterOfPosition((node.name ?? node).getStart(tree)).line);
        }
        ts.forEachChild(node, visit);
    }
    visit(tree);
    return [...positions].map((i) => ({ line: i + 1, text: lines[i].trim().slice(0, 160) }));
}

async function buildAnalysis(root, project, diagnostics, catalogOnly = false) {
    const { importMap, tsconfig } = await readProjectAliases(root, diagnostics);
    const semantic = await sourceGraph(root, tsconfig, importMap);
    const { modules, imports, aliasFor } = semantic;
    const catalog = symbolCatalog(root, semantic, importMap);
    if (catalogOnly) return { catalog };

    const result = await auditGameBindings(root, project.gameBindings, undefined, project.layout);
    diagnostics.push(...result.diagnostics);
    const views = [...result.declarations.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const entries = new Set(views.map((v) => v.entry).filter(Boolean));
    const tests = [...modules.keys()].filter((file) => file.startsWith('tests/') && file.endsWith('.test.ts'));
    const forward = new Map(),
        reverse = new Map();
    const add = (from, to, implicit = false) => {
        if (!from || !to || from === to) return;
        if (implicit) semantic.depend(from, to);
        if (!forward.has(from)) forward.set(from, new Set());
        if (!reverse.has(to)) reverse.set(to, new Set());
        forward.get(from).add(to);
        reverse.get(to).add(from);
    };
    for (const [file, edges] of imports) for (const edge of edges) add(file, edge.file);
    for (const view of views) {
        add(view.entry, view.source, true);
        for (const dependency of [view.component, view.binding, view.prefab, ...view.tables.map((t) => t.path)])
            add(view.source, dependency, true);
        for (const test of view.tests) if (modules.has(test)) add(test, view.source, true);
    }
    const known = [...modules.keys()];
    function identify(target, outputs) {
        const [subject, name] = target.split('#');
        const alias = aliasFor(subject);
        const result = resolveSubject(
            alias || isAbsolute(subject) ? local(root, resolve(root, alias ?? subject)) : subject,
            outputs.length ? unique([...known, ...outputs]) : known,
            views,
        );
        if (target.includes('#')) {
            const exports = modules.get(result.file)?.exports;
            if (name && exports?.has(name) && !target.slice(subject.length + 1).includes('#'))
                return { ...result, name };
            return { choices: exports ? [...exports.keys()].map((n) => subject + '#' + n) : result.choices };
        }
        if (result.file || result.choices?.some((choice) => choice.endsWith('.ts'))) return result;
        const matches = catalog.matches(target);
        if (matches.length !== 1)
            return matches.length ? { choices: matches.map(({ info }) => info.file + '#' + info.name) } : result;
        const { info, target: symbol } = matches[0];
        const definition = modules.get(info.file);
        const exportedName = [...definition.exports].find(
            ([, item]) => item.symbol === symbol || (item.owner && item.owner === definition.bindings.get(symbol)),
        )?.[0];
        return { file: info.file, name: exportedName };
    }
    function select(target, command, outputs = []) {
        const { file, name, view, choices } = identify(target, outputs);
        if (!file || (command === 'explain' && !view)) {
            diagnostics.push(
                createDiagnostic('FORGE_SUBJECT_UNKNOWN', 'No unique match for ' + target, {
                    hint:
                        'Use a full path, file#export or view ID. ' +
                        (choices ?? views.map((v) => v.id)).slice(0, 16).join(', '),
                }),
            );
            return { target, choices };
        }
        const affected = modules.has(file) ? semantic.affectedBy(file, name, entries) : new Set([file]);
        const related =
            view && command === 'explain' ? [view] : views.filter((v) => v.entry === file || affected.has(v.source));
        const declared = related.flatMap((v) => v.tests).filter(Boolean);
        const preview = unique(declared.filter((f) => !f.endsWith('.test.ts')));
        const plan = {
            target,
            file,
            ...(name && { symbol: name }),
            views: related.map((v) => v.id),
            tests: tests.filter((f) => affected.has(f) || declared.includes(f)).sort(),
            preview,
            unresolved: semantic.unresolved,
        };
        if (command === 'test') return plan;
        const direct = unique(reverse.get(file) ?? []).filter((path) => affected.has(path));
        if (command === 'impact')
            return {
                ...plan,
                imports: imports.get(file) ?? [],
                direct,
                affected: unique(affected),
            };
        const definition = name && catalog.definition(file, name);
        const source = definition?.file ?? file;
        const tree = modules.get(source)?.tree;
        const landmarks = tree ? sourceLandmarks(tree, tree.text) : [];
        const business = unique(
            [...closure(file, forward, entries)].filter(
                (f) => f.startsWith('assets/code/') && !f.endsWith('Binding.ts'),
            ),
        );
        const schema = project.luban?.codeOut && local(root, resolve(root, project.luban.codeOut, 'schema.ts'));
        const generated = unique(
            [
                ...related.flatMap((v) => [v.binding, ...v.tables.map((t) => t.path)]),
                ...(schema === source || outputs.includes(source) ? [source] : []),
            ].filter(Boolean),
        );
        const testTarget = view?.id ?? file + (name ? '#' + name : '');
        const verify = [
            'npm run generate',
            ...(plan.tests.length
                ? ['npm run forge -- test ' + (/^[\w./-]+$/.test(testTarget) ? testTarget : JSON.stringify(testTarget))]
                : []),
            'npm run verify',
            ...(preview.length ? ['npm run test:preview'] : []),
        ];
        if (command === 'plan') {
            const generatedTarget = generated.includes(source);
            const prefab = source.endsWith('.prefab');
            const binding = source.endsWith('Binding.ts');
            const author = view
                ? [view.source, ...business.filter((item) => dirname(item) === dirname(file))]
                : generatedTarget
                  ? binding
                      ? related.filter((v) => v.binding === source).map((v) => v.prefab)
                      : ['config-tables/']
                  : [source];
            return {
                ...plan,
                definition,
                author: unique(author),
                review: file === source ? direct : unique([file, ...direct]),
                generated,
                affected: unique(affected),
                editor: {
                    required: prefab || (generatedTarget && binding),
                    prefabs: unique(related.map((v) => v.prefab).filter(Boolean)),
                },
                registrations: unique(related.map((v) => v.entry).filter(Boolean)),
                steps: [
                    ...(prefab || (generatedTarget && binding) ? ['npm run forge -- doctor --editor'] : []),
                    ...(generatedTarget && !binding ? ['npm run forge -- table'] : []),
                    ...verify,
                ],
                ...((generatedTarget || prefab) && {
                    hint:
                        prefab || binding
                            ? 'Edit the prefab in Creator.'
                            : 'Edit the source workbook in config-tables/.',
                }),
                verify,
            };
        }
        return {
            ...plan,
            definition,
            view,
            landmarks,
            imports: imports.get(file) ?? [],
            business: business.slice(0, 32),
            generated,
            verify,
        };
    }
    return { catalog, select, modules, tests, unresolved: semantic.unresolved };
}

function runTests(root, files) {
    return new Promise((done, reject) => {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const child = spawn(
            process.execPath,
            ['--import', './tools/forge/register-tests.mjs', '--test', '--test-reporter=tap', ...files],
            { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env },
        );
        let output = '';
        const collect = (text) => {
            output = (output + text).slice(-24000);
        };
        for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', collect);
        child.once('error', reject);
        child.once('close', (code) => {
            const counts = Object.fromEntries(
                [...output.matchAll(/^# (tests|pass|fail|skipped|cancelled|todo) (\d+)/gm)].map(([, key, n]) => [
                    key,
                    Number(n),
                ]),
            );
            done({ code, counts, ...(code === 0 && counts.pass > 0 ? {} : { output }) });
        });
    });
}

export async function runDeveloperCommand(root, project, command, extra, flags) {
    const diagnostics = [];
    let summary = {};
    try {
        if (command === 'doctor') summary = await doctor(root, project, flags, diagnostics);
        else if (command === 'inspect') {
            const { inspectPreview } = await import('./inspect.mjs');
            summary = await inspectPreview(root, flags);
        } else if (command === 'fuzz') {
            const { fuzzPreview } = await import('./preview-fuzz.mjs');
            summary = await fuzzPreview(root, project, flags);
            if (summary.failed)
                diagnostics.push(createDiagnostic('FORGE_FUZZ_FAILED', summary.failed, { hint: summary.reproduce }));
        } else if (command === 'replay') {
            const { runPreview } = await import('./preview-replay.mjs');
            summary = await runPreview(root, extra[0], flags);
        } else if (command === 'context' && !extra.length) {
            const { projectContext } = await import('./project-context.mjs');
            summary = await projectContext(root, project, diagnostics);
        } else if (command === 'fix') {
            const { fixProject } = await import('./project-fix.mjs');
            summary = await fixProject(root, project, flags, diagnostics);
        } else if (command === 'capabilities') {
            const { capabilities } = await import('./project-context.mjs');
            const { catalog } = await buildAnalysis(root, project, diagnostics, true);
            summary = await capabilities(root, project, catalog);
        } else if (['api', 'symbols', 'examples'].includes(command)) {
            const { catalog } = await buildAnalysis(root, project, diagnostics, true);
            summary =
                command === 'api' ? catalog.api(extra[0], diagnostics) : catalog.search(command, extra[0], diagnostics);
        } else if (command === 'validate' || command === 'diagnose') {
            const { validate, diagnose } = await import('./validation.mjs');
            summary =
                command === 'validate'
                    ? await validate(
                          root,
                          flags,
                          diagnostics,
                          () => buildAnalysis(root, project, diagnostics),
                          runTests,
                      )
                    : await diagnose(root, diagnostics, () => doctor(root, project, flags, diagnostics));
        } else {
            const index = await buildAnalysis(root, project, diagnostics);
            if (['plan', 'impact', 'test'].includes(command)) {
                const { selectTarget } = await import('./project-context.mjs');
                summary = await selectTarget(root, project.luban, index, extra[0], command);
            } else summary = index.select(extra[0], command);
            if (command === 'test' && !diagnostics.some((d) => d.severity === 'error')) {
                summary.dryRun = !!flags['dry-run'];
                if (!summary.tests.length)
                    diagnostics.push(
                        createDiagnostic('FORGE_TEST_NONE', 'No associated Node tests for ' + extra[0], {
                            hint: 'Declare tests on the view or add a test importing this module.',
                        }),
                    );
                else if (!summary.dryRun) {
                    summary.result = await runTests(root, summary.tests);
                    if (summary.result.code !== 0)
                        diagnostics.push(createDiagnostic('FORGE_TEST_FAILED', 'Selected tests failed.'));
                    else if (!summary.result.counts.pass)
                        diagnostics.push(
                            createDiagnostic('FORGE_TEST_NOT_RUN', 'No selected test passed.', {
                                hint: 'Check for skipped or TODO tests in summary.result.output.',
                            }),
                        );
                }
            }
        }
    } catch (error) {
        if (error.artifacts) summary = { artifacts: error.artifacts };
        diagnostics.push(createDiagnostic('FORGE_' + command.toUpperCase() + '_FAILED', error.message));
    }
    return createCliReport(command, diagnostics, summary);
}
