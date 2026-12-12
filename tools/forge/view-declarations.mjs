import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

/** Both generation and the binding audit resolve keys through the same imports and initializers. */
export function createDeclarationReader(checker) {
    const declarationOf = (expr) => {
        if (!expr) return;
        let symbol = ts.isShorthandPropertyAssignment(expr.parent)
            ? checker.getShorthandAssignmentValueSymbol(expr.parent)
            : checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr);
        if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        return symbol?.valueDeclaration;
    };
    function initializer(expr, seen = new Set()) {
        if (!expr || seen.has(expr)) return;
        seen.add(expr);
        if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr))
            return initializer(expr.expression, seen);
        if (
            ts.isCallExpression(expr) &&
            ts.isPropertyAccessExpression(expr.expression) &&
            expr.expression.expression.getText() === 'Object' &&
            expr.expression.name.text === 'freeze'
        )
            return initializer(expr.arguments[0], seen);
        if (ts.isPropertyAccessExpression(expr)) {
            const obj = initializer(expr.expression, seen);
            if (obj && ts.isObjectLiteralExpression(obj)) return initializer(field(obj, expr.name.text), seen);
        }
        const decl = declarationOf(expr);
        return decl?.initializer ? initializer(decl.initializer, seen) : expr;
    }
    const literal = (node) => {
        const expr = initializer(node);
        return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined;
    };
    function keyArgs(expr, expected) {
        const call = initializer(expr);
        if (!call || !ts.isCallExpression(call) || declarationOf(call.expression)?.name?.text !== expected) return [];
        return call.arguments.map((arg) => literal(arg));
    }
    function field(obj, name) {
        const property = obj?.properties?.find((p) => p.name && (p.name.text ?? p.name.getText()) === name);
        return (
            property?.initializer ??
            (property && ts.isShorthandPropertyAssignment(property) ? property.name : undefined)
        );
    }
    return { declarationOf, initializer, literal, keyArgs, field };
}

export function indexViewDeclarations(root, layout, components, views) {
    const { checker, program } = components;
    const { declarationOf, initializer, literal, keyArgs, field } = createDeclarationReader(checker);
    const declarations = new Map(),
        registrations = new Map(),
        byId = new Map(),
        diagnostics = [];
    const bundlePaths = new Map(Object.entries(layout?.resourceBundles ?? {}).map(([path, name]) => [name, path]));
    const helpers = resolve(root, 'assets/forge/runtime/cocos-views.ts');
    const pathOf = (node) => toPosixPath(relative(root, node.getSourceFile().fileName));
    const report = (code, message, node) => {
        const tree = node.getSourceFile(),
            pos = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        diagnostics.push(
            createDiagnostic(code, message, {
                root,
                file: tree.fileName,
                line: pos.line + 1,
                column: pos.character + 1,
            }),
        );
    };
    const owner = (file) => Object.keys(layout?.features ?? {}).find((dir) => file.startsWith(dir + '/'));
    const entryClasses = new Map();
    const bundles = new Set(Object.values(layout?.features ?? {}));
    function readBootEntries(node) {
        if (ts.isCallExpression(node) && node.arguments.length === 2) {
            const bundle = literal(node.arguments[0]);
            if (bundles.has(bundle)) {
                const entry = literal(node.arguments[1]);
                const loader = node.expression;
                const isLoader = ts.isIdentifier(loader) && loader.text === 'loadInstaller';
                if (isLoader && entry && components.byName.get(entry)?.length !== 1)
                    report(
                        'FORGE_VIEW_REGISTRATION',
                        'Missing or ambiguous feature entry ' + entry + ' for ' + bundle,
                        node.arguments[1],
                    );
                if (entry && (isLoader || components.byName.has(entry))) {
                    const names = entryClasses.get(bundle) ?? new Set();
                    names.add(entry);
                    entryClasses.set(bundle, names);
                }
            }
        }
        ts.forEachChild(node, readBootEntries);
    }
    for (const file of components.authored) {
        if (layout?.boot && file.startsWith(layout.boot + '/')) {
            const tree = program.getSourceFile(resolve(root, file));
            if (tree) readBootEntries(tree);
        }
    }
    function isInstallRegistration(call) {
        const statement = call.parent;
        if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return false;
        const body = statement.parent,
            method = body.parent;
        if (
            !ts.isMethodDeclaration(method) ||
            method.body !== body ||
            method.name.getText() !== 'install' ||
            method.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
        )
            return false;
        const entry = method.parent,
            path = pathOf(entry);
        const script = components.byFile.get(path);
        const expected = entryClasses.get(layout?.features?.[owner(path)]);
        return (
            ts.isClassDeclaration(entry) &&
            !!script?.exported &&
            !!script.registered &&
            (!expected || expected.has(script.registered)) &&
            script.name === entry.name?.text &&
            path.endsWith('/' + script.name + '.ts') &&
            path.endsWith('ModuleEntry.ts') &&
            !body.statements
                .slice(0, body.statements.indexOf(statement))
                .some((s) => ts.isReturnStatement(s) || ts.isThrowStatement(s))
        );
    }
    function returnsThenable(type) {
        if (type.isUnion()) return type.types.some(returnsThenable);
        const then = type.getProperty('then');
        return !!then && checker.getTypeOfSymbol(then).getCallSignatures().length > 0;
    }
    function checkCall(call) {
        const helper = declarationOf(call.expression);
        if (!helper || resolve(helper.getSourceFile().fileName) !== helpers) return;
        const name = helper.name?.text;
        if (name === 'registerViews') {
            if (!isInstallRegistration(call))
                return report(
                    'FORGE_VIEW_REGISTRATION',
                    'Call registerViews directly in the exported feature entry’s install method',
                    call,
                );
            const list = initializer(call.arguments[1]);
            if (!list || !ts.isArrayLiteralExpression(list))
                return report('FORGE_VIEW_REGISTRATION', 'Use an explicit array of slice declarations', call);
            for (const item of list.elements) {
                const key = initializer(item)?.parent;
                if (!key || !ts.isVariableDeclaration(key)) {
                    report('FORGE_VIEW_REGISTRATION', 'Expected a named view declaration', item);
                    continue;
                }
                const entries = registrations.get(key) ?? [];
                entries.push(item);
                registrations.set(key, entries);
            }
            return;
        }
        if (name !== 'definePage' && name !== 'definePopup') return;
        const obj = initializer(call.arguments[0]),
            declaration = call.parent;
        const [id, layer] = keyArgs(field(obj, 'key'), 'defineViewKey');
        const [, bundle, asset, kind] = keyArgs(field(obj, 'prefab'), 'defineAssetKey');
        const component = declarationOf(field(obj, 'component'));
        const view = component && views.get(pathOf(component));
        const prefab =
            kind === 'Prefab' && asset && bundlePaths.has(bundle)
                ? bundlePaths.get(bundle) + '/' + asset + '.prefab'
                : undefined;
        if (!id || layer !== (name === 'definePage' ? 'page' : 'popup') || !ts.isVariableDeclaration(declaration)) {
            report('FORGE_VIEW_DECLARATION', 'Declare a named view with a matching ViewKey layer', call);
            return;
        }
        if (!view?.prefabs.includes(prefab)) {
            report(
                'FORGE_PREFAB_VIEW_ROOT',
                prefab
                    ? 'Declared Prefab root must carry the declared view component: ' + prefab
                    : 'Expected a Prefab AssetKey with a configured resource bundle and a literal runtime path',
                field(obj, 'prefab') ?? call,
            );
        }
        if (byId.has(id)) report('FORGE_UI_DUPLICATE_VIEW', 'Duplicate ViewKey ' + id, call);
        const tables = [];
        for (const prop of initializer(field(obj, 'tables'))?.properties ?? []) {
            const tuple = initializer(prop.initializer);
            const [tableId, tableBundle, tablePath, tableKind] = keyArgs(tuple?.elements?.[0], 'defineAssetKey');
            const file = bundlePaths.has(tableBundle)
                ? bundlePaths.get(tableBundle) + '/' + tablePath + '.json'
                : undefined;
            if (!tableId || tableKind !== 'JsonAsset' || !file || !existsSync(resolve(root, file)))
                report('FORGE_VIEW_TABLE', 'Unknown view table asset', prop);
            else tables.push({ id: tableId, path: file });
        }
        const tests = (initializer(field(obj, 'tests'))?.elements ?? []).map((node) => literal(node));
        for (const file of tests)
            if (!file || !existsSync(resolve(root, file)))
                report('FORGE_VIEW_TEST', 'Unknown test file: ' + file, call);
        const item = {
            id,
            source: pathOf(call),
            component: component && pathOf(component),
            className: component?.name?.text,
            registeredName: component && components.byFile.get(pathOf(component))?.registered,
            binding: view?.target ?? (component && pathOf(component).replace(/\.ts$/, 'Binding.ts')),
            prefab,
            tables,
            tests,
        };
        declarations.set(declaration, item);
        byId.set(id, item);
    }
    function visit(node) {
        if (ts.isCallExpression(node)) checkCall(node);
        if ((ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node)) && node.name.text === 'onBind') {
            const script = components.byFile.get(pathOf(node));
            const fn = ts.isMethodDeclaration(node) ? node : node.initializer;
            if (
                script?.isView &&
                script.name === node.parent.name?.text &&
                fn &&
                (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
                    checker
                        .getTypeAtLocation(fn)
                        .getCallSignatures()
                        .some((s) => returnsThenable(checker.getReturnTypeOfSignature(s))))
            ) {
                report('FORGE_VIEW_BIND_ASYNC', 'onBind must be synchronous; load dependencies in prepare', node.name);
            }
        }
        ts.forEachChild(node, visit);
    }
    for (const file of components.authored) {
        const tree = program.getSourceFile(resolve(root, file));
        if (tree) visit(tree);
    }
    for (const [decl, item] of declarations) {
        const entries = registrations.get(decl) ?? [];
        if (entries.length !== 1)
            report(
                'FORGE_VIEW_REGISTRATION',
                item.id + ' must be registered exactly once (found ' + entries.length + ')',
                decl,
            );
        if (entries.length) {
            item.entry = pathOf(entries[0]);
            if (
                !owner(item.source) ||
                owner(item.source) !== owner(item.entry) ||
                !item.entry.endsWith('ModuleEntry.ts')
            )
                report('FORGE_VIEW_REGISTRATION', 'Register the view in its own feature ModuleEntry.ts', entries[0]);
        }
    }
    return { byId, diagnostics };
}
