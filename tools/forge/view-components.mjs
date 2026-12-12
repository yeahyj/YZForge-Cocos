import { glob, readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { toPosixPath } from './diagnostics.mjs';
import { ccclassDecorators } from './module-resolution.mjs';

function baseDeclaration(declaration, checker) {
    const base = declaration.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    if (!base) return;
    const parent = checker.getTypeAtLocation(base.expression).getSymbol()?.valueDeclaration;
    return parent && ts.isClassDeclaration(parent) ? parent : undefined;
}

/** Creator serializes script UUIDs. TypeScript resolves their constructors through aliases and re-exports. */
export async function readViewComponents(
    root,
    patterns,
    workspace,
    report = (_code, message, path) => {
        throw Error(path + ': ' + message);
    },
) {
    const byFile = new Map(),
        byName = new Map(),
        byUuid = new Map();
    const authored = new Set();
    for await (const entry of glob(patterns, { cwd: root })) authored.add(toPosixPath(entry));
    const files = new Set([...authored].map((path) => resolve(root, path)));
    for await (const entry of glob('assets/forge/**/*.ts', { cwd: root })) files.add(resolve(root, entry));
    const config = ts.readConfigFile(toPosixPath(resolve(root, 'tsconfig.json')), ts.sys.readFile).config;
    const engineDeclarations = resolve(root, 'temp/declarations/cc.d.ts');
    const program = await workspace.program(
        [...files],
        ts.sys.fileExists(engineDeclarations) ? [engineDeclarations] : [],
        {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            baseUrl: root,
            paths: config?.compilerOptions?.paths,
            target: ts.ScriptTarget.ESNext,
            lib: ['lib.es2022.d.ts'],
            types: [],
        },
    );
    const checker = program.getTypeChecker();
    const cc = checker.getAmbientModules().find((symbol) => symbol.name === '"cc"');
    const types = new Map();
    function componentClass(serialized) {
        if (typeof serialized !== 'string') return;
        if (!types.has(serialized)) {
            let symbol = cc;
            for (const name of serialized.replace(/^cc\./, '').split('.')) {
                if (!symbol) break;
                symbol = checker.getExportsOfModule(symbol).find((item) => item.name === name);
                if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
            }
            const declaration = symbol?.valueDeclaration;
            types.set(serialized, declaration && ts.isClassDeclaration(declaration) ? declaration : undefined);
        }
        return types.get(serialized);
    }
    function derivesFrom(declaration, expected) {
        const visited = new Set();
        while (declaration && !visited.has(declaration)) {
            if (declaration === expected) return true;
            visited.add(declaration);
            declaration = baseDeclaration(declaration, checker);
        }
        return false;
    }
    const bridge = resolve(root, 'assets/forge/runtime/cocos-bridge.ts');
    const forgeView = program
        .getSourceFile(bridge)
        ?.statements.find((node) => ts.isClassDeclaration(node) && node.name?.text === 'ForgeView');
    for (const file of files) {
        const tree = program.getSourceFile(file);
        if (!tree) continue;
        const path = toPosixPath(relative(root, file));
        const decorators = ccclassDecorators(tree);
        if (!decorators.length) continue;
        if (decorators.length > 1) {
            report('FORGE_MULTIPLE_CCCLASS_IN_FILE', 'Only one @ccclass is allowed per script', path);
            continue;
        }
        const module = checker.getSymbolAtLocation(tree);
        for (const { parent: declaration, expression: decorator } of decorators) {
            if (!ts.isClassDeclaration(declaration) || !declaration.name || declaration.parent !== tree) continue;
            let uuid;
            try {
                uuid = JSON.parse(await readFile(file + '.meta', 'utf8')).uuid;
                if (!uuid) throw Error('Missing script UUID');
                if (byUuid.has(uuid)) throw Error('Duplicate script UUID also used by ' + byUuid.get(uuid).path);
            } catch (error) {
                report('FORGE_BINDING_SCRIPT_META', error.message, path + '.meta');
                continue;
            }
            const name = declaration.name.text,
                arg = ts.skipOuterExpressions(decorator).arguments?.[0];
            const registration = arg && checker.getTypeAtLocation(arg);
            const registered = !arg ? name : registration.isStringLiteral() ? registration.value : undefined;
            const exported =
                module &&
                checker.getExportsOfModule(module).find((item) => {
                    const symbol = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
                    return symbol.valueDeclaration === declaration;
                });
            const base = baseDeclaration(declaration, checker);
            const baseExpr = declaration.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)
                ?.types[0]?.expression;
            const baseImport =
                baseExpr && checker.getSymbolAtLocation(baseExpr)?.declarations?.find(ts.isImportSpecifier);
            const expectedFile = file.slice(0, -3) + 'Binding.ts';
            const importPath = baseImport?.parent.parent.parent.moduleSpecifier.text;
            // A new or deleted generated file has no TypeChecker declaration until the first bind.
            const awaitsBinding =
                !base &&
                importPath?.startsWith('.') &&
                (baseImport.propertyName ?? baseImport.name).text === name + 'Binding' &&
                resolve(dirname(file), importPath.replace(/\.ts$/, '') + '.ts') === expectedFile;
            let defaultTransition = false;
            const ancestors = new Set();
            for (
                let current = declaration;
                current && !ancestors.has(current);
                current = baseDeclaration(current, checker)
            ) {
                ancestors.add(current);
                const property = current.members.find(
                    (member) => member.name?.getText() === 'enableDefaultPopupTransition',
                );
                if (property) {
                    defaultTransition = property.initializer?.kind === ts.SyntaxKind.TrueKeyword;
                    break;
                }
                if (current === forgeView) break;
            }
            const script = {
                defaultTransition,
                path,
                name,
                registered,
                isView: Boolean(awaitsBinding || (forgeView && derivesFrom(base, forgeView))),
                exported: exported?.name,
                base: base?.name?.text,
                baseFile: base && resolve(base.getSourceFile().fileName),
                uuid,
            };
            byFile.set(path, script);
            byUuid.set(script.uuid, script);
            types.set(script.uuid, declaration);
            if (registered) {
                const matches = byName.get(registered) ?? [];
                matches.push(script);
                byName.set(registered, matches);
            }
        }
    }
    return {
        authored,
        checker,
        program,
        byFile,
        byName,
        byUuid,
        isComponent: (name) => !cc || derivesFrom(componentClass(name), componentClass('cc.Component')),
        accepts(actual, expected) {
            return (
                actual === expected ||
                expected === 'cc.Component' ||
                derivesFrom(componentClass(actual), componentClass(expected))
            );
        },
    };
}

export function resolveFieldType(type, target, components) {
    if (type === 'Node' || type === 'cc.Node') return { name: 'Node', module: 'cc', typeOnly: true };
    const script = components.byFile.get(type);
    if (script) {
        if (!script.exported) throw Error('Component ' + type + ' must export its class from ' + script.path);
        if (!components.isComponent(script.uuid)) throw Error(type + ' must extend a Cocos Component');
        const path = toPosixPath(relative(dirname(target), script.path));
        return {
            name: script.name,
            module: path.startsWith('.') ? path : './' + path,
            exported: script.exported,
            serialized: script.uuid,
        };
    }
    const name = type.replace(/^cc\./, '');
    const namespaced = /^(sp|dragonBones)\.([A-Za-z_$][\w$]*)$/.exec(name);
    if (!components.isComponent(namespaced ? name : 'cc.' + name)) throw Error('Unknown component type ' + type);
    if (namespaced) return { name: namespaced[1], member: namespaced[2], module: 'cc', serialized: name };
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw Error('Unknown registered component ' + type);
    return { name, module: 'cc', serialized: 'cc.' + name };
}
