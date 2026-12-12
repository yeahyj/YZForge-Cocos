import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import ts from 'typescript';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { resolveDotnet8 } from './luban.mjs';
import { createClient } from './mcp.mjs';
import { createSourceWorkspace, readProjectAliases } from './module-resolution.mjs';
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
            (ts.isClassDeclaration(node) && node.name) ||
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

async function graph(root, project, target, command, diagnostics) {
    const workspace = createSourceWorkspace();
    const { importMap } = await readProjectAliases(root, diagnostics);
    const result = await auditGameBindings(root, project.gameBindings, workspace, project.layout);
    diagnostics.push(...result.diagnostics);
    const views = [...result.declarations.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const entries = new Set(views.map((v) => v.entry).filter(Boolean));
    const prefixes = Object.keys(importMap)
        .filter((key) => key.endsWith('/'))
        .sort((a, b) => b.length - a.length);
    const aliasFor = (spec) => {
        if (Object.hasOwn(importMap, spec)) return importMap[spec];
        const prefix = prefixes.find((key) => spec.startsWith(key));
        return prefix && importMap[prefix] + spec.slice(prefix.length);
    };
    const files = (await Promise.all(['assets', 'tests'].map((dir) => walkFiles(resolve(root, dir), '.ts'))))
        .flat()
        .map((path) => local(root, path))
        .filter((file) => !file.endsWith('.d.ts'));
    const known = new Set(files);
    const testFiles = new Set(files.filter((file) => file.startsWith('tests/') && file.endsWith('.test.ts')));
    const forward = new Map(),
        reverse = new Map(),
        imports = new Map();
    const add = (from, to) => {
        if (!from || !to) return;
        known.add(to);
        if (!forward.has(from)) forward.set(from, new Set());
        if (!reverse.has(to)) reverse.set(to, new Set());
        forward.get(from).add(to);
        reverse.get(to).add(from);
    };
    for (const file of files) {
        const full = resolve(root, file);
        const edges = workspace.imports(full, await workspace.text(full));
        const resolved = [];
        for (const { spec, typeOnly, dynamic, line } of edges) {
            const alias = aliasFor(spec);
            if (!alias && !spec.startsWith('.')) continue;
            const path = local(root, alias ? resolve(root, alias) : resolve(dirname(full), spec));
            const dep = [path, path + '.ts', path + '/index.ts'].find((item) => known.has(item));
            if (!dep) continue;
            add(file, dep);
            resolved.push({ line, file: dep, typeOnly, dynamic });
        }
        imports.set(file, resolved);
    }
    for (const view of views) {
        add(view.entry, view.source);
        for (const dependency of [view.component, view.binding, view.prefab, ...view.tables.map((t) => t.path)])
            if (dependency !== view.source) add(view.source, dependency);
        for (const test of view.tests) if (known.has(test)) add(test, view.source);
    }
    const alias = aliasFor(target);
    const subject = alias || isAbsolute(target) ? local(root, resolve(root, alias ?? target)) : target;
    const { file, view, choices } = resolveSubject(subject, [...known], views);
    if (!file || (command === 'explain' && !view)) {
        diagnostics.push(
            createDiagnostic('FORGE_SUBJECT_UNKNOWN', 'No unique match for ' + target, {
                hint: 'Use a full path or view ID. ' + (choices ?? views.map((v) => v.id)).slice(0, 16).join(', '),
            }),
        );
        return { target, choices };
    }
    const affected = closure(file, reverse, entries);
    const related =
        view && command === 'explain' ? [view] : views.filter((v) => v.entry === file || affected.has(v.source));
    const declared = related.flatMap((v) => v.tests).filter(Boolean);
    const tests = unique([...affected, ...declared].filter((file) => testFiles.has(file)));
    const preview = unique(declared.filter((f) => !f.endsWith('.test.ts')));
    const plan = { target, file, views: related.map((v) => v.id), tests, preview };
    if (command === 'test') return plan;
    if (command === 'impact')
        return {
            ...plan,
            imports: imports.get(file) ?? [],
            direct: unique(reverse.get(file) ?? []),
            affected: unique(affected),
        };
    const full = resolve(root, file);
    const source = await workspace.text(full);
    const landmarks = sourceLandmarks(workspace.tree(full, source), source);
    // Keep the context local to this slice. Following the barrel exports would pull in the entire engine.
    const business = unique(
        [...closure(file, forward, entries)].filter((f) => f.startsWith('assets/code/') && !f.endsWith('Binding.ts')),
    );
    return {
        ...plan,
        view,
        landmarks,
        imports: imports.get(file),
        business: business.slice(0, 32),
        generated: [view.binding, ...view.tables.map((t) => t.path)].filter(Boolean),
        verify: [
            'npm run forge -- test ' + view.id,
            'npm run generate',
            'npm run verify',
            ...(preview.length ? ['npm run test:preview'] : []),
        ],
    };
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
        else if (command === 'inspect' || command === 'replay') {
            const { runPreview } = await import('./preview-replay.mjs');
            summary = await runPreview(root, extra[0], flags);
        } else {
            summary = await graph(root, project, extra[0], command, diagnostics);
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
