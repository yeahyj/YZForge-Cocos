import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { walkFiles } from './project-files.mjs';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const bin = (name, path) => resolve(dirname(require.resolve(name + '/package.json')), path);

async function changes(root) {
    const files = new Set();
    for (const args of [
        ['diff', '--no-renames', '--relative', '--name-only'],
        ['diff', '--cached', '--no-renames', '--relative', '--name-only'],
        ['ls-files', '--others', '--exclude-standard'],
    ]) {
        const { stdout } = await run('git', [...args, '-z', '--'], {
            cwd: root,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
        });
        for (const path of stdout.split('\0')) if (path) files.add(path);
    }
    return [...files].sort();
}

async function selectTests(root, changed, analyze) {
    let files = [];
    async function full(fallback) {
        const tests = (await walkFiles(resolve(root, 'tests'), '.test.ts')).map((file) =>
            toPosixPath(relative(root, file)),
        );
        return { mode: 'full', files, fallback, tests: tests.sort() };
    }
    if (!changed) return full();
    try {
        files = await changes(root);
    } catch {
        return full('Git changes unavailable.');
    }
    if (!files.length) return { mode: 'clean', files, tests: [] };
    const unknown = files.find((file) => !/^(?:assets|tests)\/.+\.ts$/.test(file) || file.endsWith('.d.ts'));
    if (unknown) return full('Outside the TypeScript graph: ' + unknown);
    let index;
    try {
        index = await analyze();
    } catch (error) {
        return full('Dependency graph unavailable: ' + error.message);
    }
    const missing = files.find((file) => !index.modules.get(file)?.tree);
    if (missing) return full('Removed or unknown source: ' + missing);
    const unresolved = index.unresolved.filter((f) => !index.tests.includes(f));
    if (unresolved.length) return full('Unresolved dependencies in ' + unresolved.join(', '));
    const selected = new Set(index.unresolved);
    for (const file of files) {
        const tests = index.select(file, 'test').tests;
        if (!tests?.length) return full('No known tests for ' + file);
        for (const test of tests) selected.add(test);
    }
    return { mode: 'changed', files, tests: [...selected].sort(), unresolved: index.unresolved };
}

function compilerIssues(text, diagnostics) {
    const pattern = /^(?:(.*?)\((\d+),(\d+)\): )?error (TS\d+): (.+)$/gm;
    for (const [, file, line, column, code, message] of text.matchAll(pattern)) {
        diagnostics.push(
            createDiagnostic(code, message, {
                file,
                line: line ? Number(line) : undefined,
                column: column ? Number(column) : undefined,
            }),
        );
    }
}

async function execute(root, name, args, diagnostics) {
    const before = diagnostics.length;
    try {
        await run(process.execPath, args, { cwd: root, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    } catch (error) {
        const output = [error.stdout, error.stderr].filter(Boolean).join('\n').trim();
        if (name.startsWith('typecheck')) compilerIssues(output, diagnostics);
        if (diagnostics.length === before) {
            diagnostics.push(
                createDiagnostic('FORGE_VALIDATE_' + name.toUpperCase(), name + ' failed.', {
                    hint: (output || error.message).slice(-8000),
                }),
            );
        }
    }
}

async function check(root, diagnostics) {
    const { runForgeCli } = await import('./cli.mjs');
    const report = await runForgeCli(['check'], root);
    diagnostics.push(...report.diagnostics);
}

function projectSteps(root, diagnostics) {
    const types = (config) => () =>
        execute(
            root,
            'typecheck',
            [bin('typescript', 'bin/tsc'), '--noEmit', '--pretty', 'false', '--project', config],
            diagnostics,
        );
    return {
        check: () => check(root, diagnostics),
        typecheck: types('tsconfig.json'),
        typecheckTests: types('tsconfig.test.json'),
    };
}

async function runSteps(steps, diagnostics) {
    const results = [];
    for (const [name, run] of Object.entries(steps)) {
        const start = diagnostics.length;
        try {
            await run();
        } catch (error) {
            diagnostics.push(createDiagnostic('FORGE_VALIDATE_FAILED', name + ' failed. ' + error.message));
        }
        const issues = diagnostics.slice(start);
        results.push({ name, ok: !issues.some((d) => d.severity === 'error'), issues: issues.length });
    }
    return results;
}

export async function validate(root, flags, diagnostics, analyze, runTests) {
    const selection = await selectTests(root, flags.changed, analyze);
    const summary = { ...selection, dryRun: !!flags['dry-run'], steps: [] };
    if (selection.mode === 'clean') return summary;
    const targets = selection.mode === 'changed' ? selection.files : ['.'];
    const steps = {
        lint: () =>
            execute(
                root,
                'lint',
                [bin('eslint', 'bin/eslint.js'), '--max-warnings', '0', '--no-warn-ignored', ...targets],
                diagnostics,
            ),
        format: () =>
            execute(root, 'format', [bin('prettier', 'bin/prettier.cjs'), '--check', ...targets], diagnostics),
        ...projectSteps(root, diagnostics),
        test: async () => {
            if (!summary.tests.length) {
                diagnostics.push(createDiagnostic('FORGE_TEST_NONE', 'No Node tests found in tests/.'));
                return;
            }
            summary.result = await runTests(root, summary.tests);
            if (summary.result.code !== 0)
                diagnostics.push(createDiagnostic('FORGE_TEST_FAILED', 'Selected tests failed.'));
            else if (!summary.result.counts.pass)
                diagnostics.push(createDiagnostic('FORGE_TEST_NOT_RUN', 'No selected test passed.'));
        },
    };
    summary.steps = Object.keys(steps);
    if (!summary.dryRun) summary.results = await runSteps(steps, diagnostics);
    return summary;
}

export async function diagnose(root, diagnostics, doctor) {
    const summary = {};
    summary.results = await runSteps(
        {
            doctor: async () => {
                summary.environment = await doctor();
            },
            ...projectSteps(root, diagnostics),
        },
        diagnostics,
    );
    const groups = new Map();
    for (const { code, severity, message, file, line, column, hint } of diagnostics) {
        if (!groups.has(code)) groups.set(code, { code, severity, count: 0, message, hint, locations: [] });
        const group = groups.get(code);
        group.count++;
        if (file && group.locations.length < 5) group.locations.push({ file, line, column });
    }
    summary.groups = [...groups.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code, 'en'));
    return summary;
}
