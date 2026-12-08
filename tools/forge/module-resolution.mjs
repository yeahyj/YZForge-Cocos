import { readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';
import { createDiagnostic } from './diagnostics.mjs';

export function createSourceWorkspace() {
    const texts = new Map(),
        trees = new Map(),
        imports = new Map();
    const canonical = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames);
    const text = (file) => {
        const path = canonical(resolve(file));
        if (!texts.has(path)) texts.set(path, readFile(file, 'utf8'));
        return texts.get(path);
    };
    const tree = (file, source) => {
        const path = canonical(resolve(file));
        if (!trees.has(path)) trees.set(path, ts.createSourceFile(resolve(file), source, ts.ScriptTarget.Latest, true));
        return trees.get(path);
    };
    return {
        text,
        tree,
        async program(files, declarations, options) {
            await Promise.all(files.map(async (file) => tree(file, await text(file))));
            const host = ts.createCompilerHost(options, true);
            const load = host.getSourceFile.bind(host);
            host.getSourceFile = (file, ...args) => trees.get(canonical(resolve(file))) ?? load(file, ...args);
            return ts.createProgram([...files, ...declarations], options, host);
        },
        imports(file, source) {
            const path = resolve(file);
            if (!imports.has(path)) imports.set(path, extractImports(path, source, tree(path, source)));
            return imports.get(path);
        },
    };
}

export function extractImports(
    filePath,
    sourceText,
    sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true),
) {
    const edges = [];

    const record = (node, specNode, isTypeOnly, eager = true) => {
        if (!specNode || !ts.isStringLiteralLike(specNode)) return;
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        edges.push({
            spec: specNode.text,
            typeOnly: Boolean(isTypeOnly),
            eager,
            line: pos.line + 1,
            column: pos.character + 1,
        });
    };

    const visit = (node) => {
        if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
            const clause = node.importClause;
            const onlyTypes =
                Boolean(clause?.isTypeOnly) ||
                (!clause?.name &&
                    clause?.namedBindings &&
                    ts.isNamedImports(clause.namedBindings) &&
                    clause.namedBindings.elements.length > 0 &&
                    clause.namedBindings.elements.every((el) => el.isTypeOnly));
            record(node, node.moduleSpecifier, onlyTypes);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
            const onlyTypes =
                Boolean(node.isTypeOnly) ||
                (node.exportClause &&
                    ts.isNamedExports(node.exportClause) &&
                    node.exportClause.elements.length > 0 &&
                    node.exportClause.elements.every((el) => el.isTypeOnly));
            record(node, node.moduleSpecifier, onlyTypes);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            record(node, node.argument.literal, true, false);
        } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
            record(node, node.arguments[0], false, false);
        }
        ts.forEachChild(node, visit);
    };

    visit(sf);
    return edges;
}

export async function mirrorMissingAliases(root) {
    const file = resolve(root, 'import-map.json');
    const paths = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile).config?.compilerOptions?.paths;
    const source = await readFile(file, 'utf8').catch(() => null);
    if (!paths || !source) return;
    let map;
    try {
        map = JSON.parse(source);
    } catch {
        return;
    }
    if (!map?.imports || typeof map.imports !== 'object') return;
    let changed = false;
    for (const [alias, targets] of Object.entries(paths)) {
        if (!alias.startsWith('@') || !Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== 'string')
            continue;
        const prefix = alias.endsWith('/*'),
            key = prefix ? alias.slice(0, -1) : alias,
            target = targets[0];
        if (Object.hasOwn(map.imports, key) || !(prefix ? target.endsWith('/*') : target.endsWith('.ts'))) continue;
        const dest = prefix ? target.slice(0, -1) : target;
        const info = await stat(resolve(root, dest)).catch(() => null);
        if (!(prefix ? info?.isDirectory() : info?.isFile())) continue;
        map.imports[key] = dest;
        changed = true;
    }
    if (changed) {
        const { formatWithPrettier } = await import('./format.mjs');
        await writeFile(file, await formatWithPrettier(JSON.stringify(map), file));
    }
}

export async function readProjectAliases(root, diagnostics) {
    // 1. Verify import-map.json <-> tsconfig.json <-> settings/v2/packages/project.json parity
    const tsconfigPath = resolve(root, 'tsconfig.json');
    const importMapPath = resolve(root, 'import-map.json');
    const cocosProjectPath = resolve(root, 'settings/v2/packages/project.json');

    let tsPaths = {};
    let importMap = {};
    try {
        const tsconfigRaw = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
        tsPaths = tsconfigRaw.config?.compilerOptions?.paths ?? {};
    } catch {
        diagnostics.push(
            createDiagnostic('FORGE_TSCONFIG_MISSING', 'Cannot read tsconfig.json', { root, file: tsconfigPath }),
        );
    }

    try {
        const parsedImportMap = JSON.parse(await readFile(importMapPath, 'utf8'));
        importMap = parsedImportMap?.imports ?? {};
    } catch {
        diagnostics.push(
            createDiagnostic('FORGE_IMPORT_MAP_MISSING', 'Missing or invalid import-map.json at project root', {
                root,
                file: importMapPath,
                hint: 'Create import-map.json mirroring tsconfig.json paths for Cocos Creator 3.8.',
            }),
        );
    }

    try {
        const cocosProject = JSON.parse(await readFile(cocosProjectPath, 'utf8'));
        if (cocosProject?.script?.importMap !== 'project://import-map.json') {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_COCOS_IMPORT_MAP_UNLINKED',
                    'settings/v2/packages/project.json must set script.importMap to "project://import-map.json"',
                    {
                        root,
                        file: cocosProjectPath,
                        hint: 'Set "script": { "importMap": "project://import-map.json" } in settings/v2/packages/project.json.',
                    },
                ),
            );
        }
    } catch {
        // Optional in minimal standalone fixtures if settings/ is absent
    }

    for (const [tsKey, targets] of Object.entries(tsPaths)) {
        if (tsKey.startsWith('db://')) continue;
        const firstTarget = Array.isArray(targets) ? targets[0] : '';
        if (tsKey.endsWith('/*')) {
            const mapKey = tsKey.slice(0, -1);
            const expectedTarget = firstTarget.slice(0, -1);
            if (importMap[mapKey] !== expectedTarget) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_ALIAS_MISMATCH',
                        `tsconfig path "${tsKey}" -> "${firstTarget}" is not mirrored as "${mapKey}" -> "${expectedTarget}" in import-map.json`,
                        {
                            root,
                            file: importMapPath,
                            hint: 'Keep trailing-slash directory prefixes identical between tsconfig.json and import-map.json.',
                        },
                    ),
                );
            }
        } else if (importMap[tsKey] !== firstTarget) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_ALIAS_MISMATCH',
                    `tsconfig exact alias "${tsKey}" -> "${firstTarget}" does not match import-map.json ("${String(importMap[tsKey])}")`,
                    { root, file: importMapPath },
                ),
            );
        }
    }

    for (const [key, mapped] of Object.entries(importMap)) {
        const tsKey = key.endsWith('/') ? key + '*' : key;
        const targets = tsPaths[tsKey];
        const target = key.endsWith('/') ? mapped + '*' : mapped;
        if (!Array.isArray(targets) || targets.length !== 1 || targets[0] !== target) {
            diagnostics.push(
                createDiagnostic('FORGE_ALIAS_MISMATCH', `Import "${key}" is not mirrored in tsconfig.`, {
                    root,
                    file: importMapPath,
                }),
            );
        }
        if (
            !key.endsWith('/') &&
            (typeof mapped !== 'string' ||
                !mapped.endsWith('.ts') ||
                !(await stat(resolve(root, mapped)).catch(() => null))?.isFile())
        ) {
            diagnostics.push(
                createDiagnostic('FORGE_ALIAS_TARGET_INVALID', `Import "${key}" must name an existing .ts file.`, {
                    root,
                    file: importMapPath,
                }),
            );
        }
    }

    return { tsconfigPath, importMap };
}
