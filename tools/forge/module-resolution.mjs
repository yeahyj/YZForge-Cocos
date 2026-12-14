import { lstatSync, realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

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
            const path = canonical(resolve(file));
            if (!imports.has(path)) imports.set(path, extractImports(file, source, tree(file, source)));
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
            dynamic: ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword,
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
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            record(node, node.moduleReference.expression, node.isTypeOnly);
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

/** Share the same decorator names between the bundle gate and the binding compiler. */
export function ccclassDecorators(tree) {
    const decorators = [];
    if (!tree.text.includes('ccclass')) return decorators;
    // Track the owner of a member so an unrelated object's own ccclass is not treated as a Cocos decorator.
    const aliases = new Map([
        ['cc', 'cc'],
        ['_decorator', '_decorator'],
        ['ccclass', 'ccclass'],
    ]);
    function member(base, key) {
        if (base === 'cc' && key === '_decorator') return '_decorator';
        if ((base === 'cc' || base === '_decorator') && key === 'ccclass') return 'ccclass';
    }
    function role(expression) {
        if (!expression) return;
        const expr = ts.skipOuterExpressions(expression);
        if (ts.isIdentifier(expr)) return aliases.get(expr.text);
        if (ts.isPropertyAccessExpression(expr)) return member(role(expr.expression), expr.name.text);
        if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression))
            return member(role(expr.expression), expr.argumentExpression.text);
    }
    function bind(name, value) {
        if (ts.isIdentifier(name)) aliases.set(name.text, value);
        else if (ts.isObjectBindingPattern(name)) {
            for (const item of name.elements) {
                const key = item.propertyName ?? item.name;
                const property = ts.isComputedPropertyName(key)
                    ? ts.isStringLiteralLike(key.expression) && key.expression.text
                    : key.text;
                bind(item.name, member(value, property));
            }
        }
    }
    for (const statement of tree.statements) {
        if (ts.isImportDeclaration(statement) && statement.importClause) {
            const base = statement.moduleSpecifier.text === 'cc' ? 'cc' : undefined;
            const { name, namedBindings } = statement.importClause;
            if (name) bind(name, base);
            if (!namedBindings) continue;
            if (ts.isNamespaceImport(namedBindings)) bind(namedBindings.name, base);
            else
                for (const item of namedBindings.elements)
                    bind(item.name, member(base, (item.propertyName ?? item.name).text));
        } else if (ts.isVariableStatement(statement)) {
            for (const item of statement.declarationList.declarations) bind(item.name, role(item.initializer));
        } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
            bind(statement.name, undefined);
        }
    }
    function visit(node) {
        if (ts.isDecorator(node)) {
            const expr = ts.skipOuterExpressions(node.expression);
            const target = ts.isCallExpression(expr) ? expr.expression : expr;
            if (role(target) === 'ccclass') decorators.push(node);
        }
        ts.forEachChild(node, visit);
    }
    visit(tree);
    return decorators;
}

/** Resolve inherited paths with TypeScript without enumerating sources, running plugins or reading outside the project. */
export function inspectAliasConfig(root, config) {
    const explicit = config?.compilerOptions?.paths;
    const fallback = { paths: explicit ?? {}, inherited: false };
    if (config?.extends === undefined && config?.compilerOptions?.baseUrl === undefined) return fallback;
    const localFile = (file) => {
        const path = resolve(root, file);
        const local = relative(root, path);
        if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return false;
        try {
            const info = lstatSync(path);
            return info.isFile() && info.nlink === 1 && !relative(path, realpathSync.native(path));
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
            return false;
        }
    };
    try {
        const raw = structuredClone(config);
        // A freshly created project can be checked before Creator has generated temp/.
        if (raw.extends === './temp/tsconfig.cocos.json' && !ts.sys.fileExists(resolve(root, raw.extends)))
            delete raw.extends;
        const host = {
            useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
            fileExists: localFile,
            readFile: (file) => (localFile(file) ? ts.sys.readFile(resolve(root, file)) : undefined),
            readDirectory: () => [],
        };
        const { options, errors } = ts.parseJsonConfigFileContent(
            raw,
            host,
            resolve(root),
            undefined,
            resolve(root, 'tsconfig.json'),
        );
        const failure = errors.find((item) => item.code !== 18002 && item.code !== 18003);
        if (failure) return { ...fallback, issue: ts.flattenDiagnosticMessageText(failure.messageText, ' ') };
        const paths = options.paths ?? {};
        const inherited = explicit === undefined && Object.keys(paths).length > 0;
        const base = options.baseUrl ?? options.pathsBasePath ?? root;
        if (relative(root, base))
            return {
                paths,
                inherited,
                issue:
                    'TypeScript aliases resolve from ' +
                    base +
                    '. Align baseUrl and paths with the project root before editing import-map.json.',
            };
        return { paths, inherited };
    } catch (error) {
        return { ...fallback, issue: error.message };
    }
}

export async function missingAliasMappings(root, paths, imports) {
    const additions = {};
    const skipped = [];
    for (const [alias, targets] of Object.entries(paths)) {
        if (!alias.startsWith('@')) continue;
        const prefix = alias.endsWith('/*'),
            key = prefix ? alias.slice(0, -1) : alias;
        if (!Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== 'string' || key.includes('*')) {
            skipped.push({ alias, reason: 'Expected a single explicit TypeScript target.' });
            continue;
        }
        const target = targets[0];
        if (Object.hasOwn(imports, key)) {
            if (target !== (prefix ? imports[key] + '*' : imports[key]))
                skipped.push({ alias, reason: 'Existing mapping differs.' });
            continue;
        }
        const dest = prefix ? target.slice(0, -1) : target;
        const path = resolve(root, dest);
        const local = relative(root, path);
        if (
            !target.endsWith(prefix ? '/*' : '.ts') ||
            prefix !== key.endsWith('/') ||
            dest.includes('*') ||
            isAbsolute(dest) ||
            isAbsolute(local) ||
            local === '..' ||
            local.startsWith('..' + sep) ||
            (await realpath(path).catch(() => null)) !== path
        ) {
            skipped.push({ alias, reason: 'Expected a local target with matching case and no symbolic links.' });
            continue;
        }
        const info = await stat(path).catch(() => null);
        if (prefix ? info?.isDirectory() : info?.isFile()) additions[key] = dest;
        else skipped.push({ alias, reason: 'Expected an existing directory or TypeScript file.' });
    }
    for (const key of Object.keys(imports)) {
        const alias = key.endsWith('/') ? key + '*' : key;
        if (key.startsWith('@') && !Object.hasOwn(paths, alias))
            skipped.push({ alias, reason: 'Missing from tsconfig.json.' });
    }
    return { additions, skipped };
}

export async function readProjectAliases(root, diagnostics) {
    // 1. Verify import-map.json <-> tsconfig.json <-> settings/v2/packages/project.json parity
    const tsconfigPath = resolve(root, 'tsconfig.json');
    const importMapPath = resolve(root, 'import-map.json');
    const cocosProjectPath = resolve(root, 'settings/v2/packages/project.json');

    const tsconfig = ts.readConfigFile(toPosixPath(tsconfigPath), ts.sys.readFile);
    const { paths: tsPaths, issue } = inspectAliasConfig(root, tsconfig.config);
    let importMap = {};
    if (tsconfig.error) {
        const issue = tsconfig.error;
        const pos = issue.file?.getLineAndCharacterOfPosition(issue.start ?? 0);
        diagnostics.push(
            createDiagnostic(
                issue.file ? 'FORGE_TSCONFIG_INVALID' : 'FORGE_TSCONFIG_MISSING',
                ts.flattenDiagnosticMessageText(issue.messageText, '\n'),
                { root, file: tsconfigPath, line: pos && pos.line + 1, column: pos && pos.character + 1 },
            ),
        );
    } else if (issue) diagnostics.push(createDiagnostic('FORGE_ALIAS_CONFIG', issue, { root, file: tsconfigPath }));

    try {
        const parsedImportMap = JSON.parse(await readFile(importMapPath, 'utf8'));
        if (
            !parsedImportMap?.imports ||
            typeof parsedImportMap.imports !== 'object' ||
            Array.isArray(parsedImportMap.imports)
        )
            throw Error('Expected an imports object');
        importMap = parsedImportMap.imports;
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
    } catch (error) {
        if (error.code !== 'ENOENT')
            diagnostics.push(
                createDiagnostic('FORGE_COCOS_IMPORT_MAP_UNLINKED', error.message, { root, file: cocosProjectPath }),
            );
    }

    for (const [tsKey, targets] of Object.entries(tsPaths)) {
        if (!tsKey.startsWith('@')) continue;
        const key = tsKey.endsWith('/*') ? tsKey.slice(0, -1) : tsKey;
        if (!Object.hasOwn(importMap, key)) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_ALIAS_MISMATCH',
                    `tsconfig alias "${tsKey}" -> ${JSON.stringify(targets)} missing from import-map.json`,
                    {
                        root,
                        file: importMapPath,
                        hint: 'Run npm run forge -- fix to preview valid missing aliases.',
                    },
                ),
            );
        }
    }

    for (const [key, mapped] of Object.entries(importMap)) {
        if (!key.startsWith('@')) continue;
        const directory = key.endsWith('/');
        const tsKey = directory ? key + '*' : key;
        const targets = tsPaths[tsKey];
        const target = directory ? mapped + '*' : mapped;
        if (!Array.isArray(targets) || targets.length !== 1 || targets[0] !== target) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_ALIAS_MISMATCH',
                    `Expected "${tsKey}": [${JSON.stringify(target)}] in tsconfig.json, found ${JSON.stringify(targets)}.`,
                    {
                        root,
                        file: importMapPath,
                    },
                ),
            );
        }
        const info =
            typeof mapped === 'string' && mapped.endsWith(directory ? '/' : '.ts')
                ? await stat(resolve(root, mapped)).catch(() => null)
                : undefined;
        if (!(directory ? info?.isDirectory() : info?.isFile())) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_ALIAS_TARGET_INVALID',
                    `Import "${key}" must name an existing ${directory ? 'directory ending with /' : '.ts file'}.`,
                    {
                        root,
                        file: importMapPath,
                    },
                ),
            );
        }
    }

    const config = tsconfig.config ?? {};
    return { tsconfig: { ...config, compilerOptions: { ...config.compilerOptions, paths: tsPaths } }, importMap };
}
