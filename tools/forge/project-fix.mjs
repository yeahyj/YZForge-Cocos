import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { createDiagnostic } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { inspectAliasConfig, missingAliasMappings } from './module-resolution.mjs';
import { projectFacts } from './project-context.mjs';
import { guidanceFiles, refreshGuidance } from './project-guidance.mjs';

async function regularFile(root, file) {
    const path = resolve(root, file);
    const entry = await lstat(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (!entry) return;
    if (!entry.isFile() || entry.nlink !== 1 || relative(path, await realpath(path)))
        throw Error('Expected a regular file inside the project without links: ' + file);
    return readFile(path, 'utf8');
}

// Reject duplicate keys before parsing. A JSON round trip would silently discard user entries.
function uniqueKeys(node) {
    if (ts.isObjectLiteralExpression(node)) {
        const names = new Set();
        for (const field of node.properties) {
            const name = field.name?.text;
            if (!name || names.has(name)) throw Error('Ambiguous JSON key: ' + name);
            names.add(name);
        }
    }
    ts.forEachChild(node, uniqueKeys);
}

async function aliasChange(root, source, skipped) {
    const file = 'import-map.json';
    const raw = await regularFile(root, 'tsconfig.json');
    if (!raw) throw Error('Missing tsconfig.json');
    const config = ts.parseConfigFileTextToJson('tsconfig.json', raw);
    const { paths, inherited, issue } = inspectAliasConfig(root, config.config);
    if (issue) throw Error(issue);
    const { imports } = JSON.parse(source);
    if (
        config.error ||
        (!inherited && !config.config?.compilerOptions?.paths) ||
        !paths ||
        typeof paths !== 'object' ||
        Array.isArray(paths) ||
        !imports ||
        typeof imports !== 'object' ||
        Array.isArray(imports)
    )
        throw Error('Expected tsconfig compilerOptions.paths and import-map imports objects.');
    uniqueKeys(ts.parseJsonText('tsconfig.json', raw));
    const tree = ts.parseJsonText(file, source);
    uniqueKeys(tree);
    const { additions, skipped: manual } = await missingAliasMappings(root, paths, imports);
    skipped.push(...manual.map((item) => ({ file, ...item })));
    if (!Object.keys(additions).length) return;
    const aliases = tree.statements[0].expression.properties.find((field) => field.name.text === 'imports').initializer;
    const start = aliases.getStart(tree) + 1;
    const insert = JSON.stringify(additions).slice(1, -1) + (aliases.properties.length ? ',' : '');
    const text = await formatWithPrettier(source.slice(0, start) + insert + source.slice(start), resolve(root, file));
    return { file, source, text, action: 'mirror-aliases', additions };
}

async function apply(root, change) {
    const { file, source, text } = change;
    const path = resolve(root, file);
    const temporary = path + '.' + randomUUID() + '.tmp';
    if ((await regularFile(root, file)) !== source) throw Error('File changed while planning fixes: ' + file);
    await writeFile(temporary, text, { flag: 'wx' });
    try {
        if ((await regularFile(root, file)) !== source) throw Error('File changed while planning fixes: ' + file);
        await rename(temporary, path);
    } finally {
        await unlink(temporary).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
        });
    }
}

/** Plan only deterministic project text fixes. AssetDB and Creator are never contacted. */
export async function fixProject(root, project, flags, diagnostics, { aliasesOnly = false } = {}) {
    if (flags.write && flags['dry-run']) {
        diagnostics.push(createDiagnostic('FORGE_CLI_ARGS', 'Choose either --dry-run or --write.'));
        return {};
    }
    const facts = !aliasesOnly && (await projectFacts(root, project));
    const changes = [],
        skipped = [],
        written = [];
    for (const file of ['import-map.json', ...(aliasesOnly ? [] : guidanceFiles)]) {
        try {
            const source = await regularFile(root, file);
            if (source === undefined) {
                if (file === 'import-map.json') skipped.push({ file, reason: 'Missing import map.' });
                continue;
            }
            if (file === 'import-map.json') {
                const change = await aliasChange(root, source, skipped);
                if (change) changes.push(change);
            } else {
                const { text, skip } = refreshGuidance(source, facts);
                if (skip) skipped.push({ file, reason: skip });
                if (text !== undefined && text !== source)
                    changes.push({ file, source, text, action: 'refresh-guidance' });
            }
        } catch (error) {
            diagnostics.push(createDiagnostic('FORGE_FIX_UNSAFE', error.message, { file }));
        }
    }
    if (flags.write && !diagnostics.length) {
        for (const change of changes) {
            try {
                await apply(root, change);
                written.push(change.file);
            } catch (error) {
                diagnostics.push(createDiagnostic('FORGE_FIX_WRITE', error.message, { file: change.file }));
                break;
            }
        }
    }
    return {
        dryRun: !flags.write,
        changes: changes.map(({ file, action, additions }) => ({ file, action, ...(additions && { additions }) })),
        ...(changes.some((change) => change.action === 'refresh-guidance') && {
            guidance: { features: facts.features, resourceBundles: facts.resourceBundles, commands: facts.commands },
        }),
        skipped,
        written,
        next: diagnostics.length
            ? []
            : !flags.write && changes.length
              ? ['npm run forge -- fix --write']
              : ['npm run forge -- check'],
    };
}
