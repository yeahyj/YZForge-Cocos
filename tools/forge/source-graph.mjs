import { basename, dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { toPosixPath } from './diagnostics.mjs';
import { createSourceWorkspace } from './module-resolution.mjs';
import { walkFiles } from './project-files.mjs';

// A module owns one node per top-level declaration and one per public export name.
// An import through a barrel depends on the requested name, including its aliases, never every sibling.
function vertex(mod) {
    const node = { file: mod.file, consumers: new Set() };
    mod.nodes.add(node);
    if (mod.any) node.consumers.add(mod.any);
    return node;
}

function connect(consumer, dependency) {
    if (consumer && dependency && consumer !== dependency) dependency.consumers.add(consumer);
}

// An initializer such as registry.set(key, value) can change the result of another
// export without that export ever reading the initializer's return value.
function hasEagerEffect(node) {
    if (ts.isTypeNode(node) || ts.isFunctionLike(node)) return false;
    if (ts.isPropertyDeclaration(node) && !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static)) return false;
    if (
        ts.isCallExpression(node) ||
        ts.isNewExpression(node) ||
        ts.isTaggedTemplateExpression(node) ||
        ts.isAwaitExpression(node) ||
        ts.isDeleteExpression(node) ||
        ts.isPostfixUnaryExpression(node) ||
        (ts.isPrefixUnaryExpression(node) &&
            [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) ||
        (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind))
    )
        return true;
    return ts.forEachChild(node, hasEagerEffect) === true;
}

function defineModule(file, tree, checker) {
    const mod = { file, tree, nodes: new Set(), exports: new Map(), owners: new Map(), bindings: new Map(), uses: [] };
    mod.any = vertex(mod);
    mod.init = vertex(mod);
    const moduleSymbol = checker.getSymbolAtLocation(tree);
    for (const symbol of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
        const node = vertex(mod);
        mod.exports.set(symbol.name, { node, symbol });
        connect(node, mod.init);
    }
    for (const statement of tree.statements) {
        if (ts.isExportDeclaration(statement) || ts.isImportDeclaration(statement)) continue;
        const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
        for (const declaration of declarations) {
            const name = declaration.name;
            const symbol = name && ts.isIdentifier(name) && checker.getSymbolAtLocation(name);
            if (!symbol) {
                mod.owners.set(declaration, mod.init);
                continue;
            }
            const owner = mod.bindings.get(symbol) ?? vertex(mod);
            mod.bindings.set(symbol, owner);
            mod.owners.set(declaration, owner);
            if (hasEagerEffect(declaration)) connect(mod.init, owner);
        }
    }
    return mod;
}

function bindImports(mod, modules, checker, pathOf, unresolved) {
    const bind = (name, dep, key) => {
        const symbol = checker.getSymbolAtLocation(name);
        const target = dep.exports.get(key)?.node ?? dep.any;
        if (symbol) mod.bindings.set(symbol, target);
        // Unused imports still participate in type checking but do not taint unrelated exports.
        connect(mod.any, target);
    };
    // A re-export can precede its local import.
    const statements = [
        ...mod.tree.statements.filter(ts.isImportDeclaration),
        ...mod.tree.statements.filter(ts.isExportDeclaration),
    ];
    for (const stmt of statements) {
        const dep = stmt.moduleSpecifier && modules.get(pathOf(mod, stmt.moduleSpecifier));
        if (ts.isImportDeclaration(stmt)) {
            if (!dep) continue;
            const clause = stmt.importClause;
            if (clause?.name) bind(clause.name, dep, 'default');
            const bindings = clause?.namedBindings;
            if (bindings && ts.isNamedImports(bindings)) {
                for (const item of bindings.elements) bind(item.name, dep, (item.propertyName ?? item.name).text);
            } else if (bindings) bind(bindings.name, dep);
            if (!clause || (!clause.name && bindings?.elements?.length === 0)) connect(mod.init, dep.any);
        } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const item of stmt.exportClause.elements) {
                const name = (item.propertyName ?? item.name).text;
                const target = dep
                    ? (dep.exports.get(name)?.node ?? dep.any)
                    : mod.bindings.get(checker.getExportSpecifierLocalTargetSymbol(item));
                connect(mod.exports.get(item.name.text)?.node, target);
            }
        } else if (dep && stmt.exportClause) {
            connect(mod.exports.get(stmt.exportClause.name.text)?.node, dep.any);
        } else if (dep) {
            for (const [name, item] of dep.exports) {
                const inferred = mod.exports.get(name);
                // A local declaration or explicit export takes precedence over export *.
                if (name !== 'default' && inferred?.symbol === item.symbol) connect(inferred.node, item.node);
            }
        }
    }
    for (const item of mod.exports.values()) {
        const { symbol, node } = item;
        const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        const source = resolved.declarations?.[0]?.getSourceFile();
        const owner = source && modules.get(pathOf(mod, source))?.bindings.get(resolved);
        connect(node, owner);
        if (owner?.file === mod.file) item.owner = owner;
    }

    function visit(node, owner) {
        if (ts.isIdentifier(node)) {
            const symbol = ts.isShorthandPropertyAssignment(node.parent)
                ? checker.getShorthandAssignmentValueSymbol(node.parent)
                : checker.getSymbolAtLocation(node);
            const dep = mod.bindings.get(symbol);
            if (dep && owner !== dep) {
                connect(owner, dep);
                mod.uses.push({ node, symbol });
            }
        }
        const call =
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require'));
        if (call || ts.isImportTypeNode(node) || ts.isExternalModuleReference(node)) {
            const argument = call
                ? node.arguments[0]
                : ts.isImportTypeNode(node)
                  ? node.argument.literal
                  : node.expression;
            if (argument && ts.isStringLiteralLike(argument)) {
                const dep = modules.get(pathOf(mod, argument));
                if (dep) {
                    let qualifier = ts.isImportTypeNode(node) ? node.qualifier : undefined;
                    while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
                    const item = qualifier && dep.exports.get(qualifier.text);
                    connect(owner, item?.node ?? dep.any);
                    if (item) mod.uses.push({ node: qualifier, symbol: item.symbol });
                }
            } else unresolved.add(mod.file);
        }
        ts.forEachChild(node, (child) => visit(child, owner));
    }
    for (const [node, owner] of mod.owners) visit(node, owner);
}

export async function sourceGraph(root, config, importMap) {
    const files = (await Promise.all(['assets', 'tests'].map((dir) => walkFiles(resolve(root, dir), '.ts'))))
        .flat()
        .filter((file) => !file.endsWith('.d.ts'));
    const local = (file) => toPosixPath(relative(root, file));
    const workspace = createSourceWorkspace();
    const program = await workspace.program(files, [], {
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        baseUrl: root,
        paths: config.compilerOptions?.paths,
        strict: true,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
        lib: ['lib.es2022.d.ts'],
        types: [],
    });
    const checker = program.getTypeChecker();
    const modules = new Map(
        files.map((file) => [local(file), defineModule(local(file), program.getSourceFile(file), checker)]),
    );
    const paths = new Map(
        [...modules.keys()].map((file) => [ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase(), file]),
    );
    const prefixes = Object.keys(importMap)
        .filter((key) => key.endsWith('/'))
        .sort((a, b) => b.length - a.length);
    const aliasFor = (spec) => {
        if (Object.hasOwn(importMap, spec)) return importMap[spec];
        const prefix = prefixes.find((key) => spec.startsWith(key));
        return prefix && importMap[prefix] + spec.slice(prefix.length);
    };
    const lookup = (mod, spec) => {
        const alias = aliasFor(spec);
        if (!alias && !spec.startsWith('.')) return;
        const path = local(alias ? resolve(root, alias) : resolve(dirname(mod.tree.fileName), spec));
        for (const candidate of [path, path + '.ts', path + '/index.ts', path.replace(/\.js$/i, '.ts')]) {
            const match = paths.get(ts.sys.useCaseSensitiveFileNames ? candidate : candidate.toLowerCase());
            if (match) return match;
        }
    };
    const pathOf = (mod, node) => (ts.isSourceFile(node) ? local(node.fileName) : lookup(mod, node.text));
    const imports = new Map(),
        unresolved = new Set();
    for (const mod of modules.values()) {
        const edges = workspace.imports(mod.tree.fileName, mod.tree.text);
        const resolved = [];
        for (const { spec, typeOnly, dynamic, line } of edges) {
            const file = lookup(mod, spec);
            if (file) resolved.push({ line, file, typeOnly, dynamic });
            else if ((spec.startsWith('.') && !/\.(?:mjs|json|cjs)$/.test(spec)) || aliasFor(spec))
                unresolved.add(mod.file);
        }
        imports.set(mod.file, resolved);
        bindImports(mod, modules, checker, pathOf, unresolved);
    }
    // A view depends on its serialized bindings, prefabs and tables, including non-TypeScript assets.
    function depend(from, to) {
        if (!from || !to || from === to) return;
        if (!modules.has(to)) {
            const mod = { file: to, nodes: new Set() };
            mod.any = vertex(mod);
            modules.set(to, mod);
        }
        connect(modules.get(from)?.init, modules.get(to).any);
    }

    function affectedBy(file, name, entries) {
        const mod = modules.get(file);
        const queue = new Set(name ? [mod.exports.get(name).owner ?? mod.exports.get(name).node] : mod.nodes);
        // An opaque loader in application or helper code can dispatch to any asset.
        // Unresolved test files are reported separately and included by validate --changed.
        if (file.startsWith('assets/')) {
            for (const source of unresolved) {
                if (!source.endsWith('.test.ts')) queue.add(modules.get(source).init);
            }
        }
        const affected = new Set();
        for (const node of queue) {
            affected.add(node.file);
            if (node.file !== file && entries.has(node.file)) {
                // Registration depends on every view in this bundle. Do not traverse it
                // backwards into sibling views, but keep independent exports (e.g. context types).
                const entry = modules.get(node.file);
                const installer = entry.exports.get(basename(node.file, '.ts'))?.owner;
                if (node === entry.any || node === entry.init || node === installer) continue;
            }
            for (const next of node.consumers) queue.add(next);
        }
        return affected;
    }
    return { modules, checker, imports, aliasFor, depend, affectedBy, unresolved: [...unresolved].sort() };
}
