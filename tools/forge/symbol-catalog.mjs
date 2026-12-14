import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

const position = (root, node) => {
    const tree = node.getSourceFile();
    const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart());
    return { file: toPosixPath(relative(root, tree.fileName)), line: line + 1, column: character + 1 };
};
const kindOf = (decl) => (ts.isVariableDeclaration(decl) ? 'Variable' : ts.SyntaxKind[decl.kind]);
const text = (parts) => ts.displayPartsToString(parts).trim().slice(0, 300);
const short = (str, size) => (str.length <= size ? str : str.slice(0, size) + '…');

function describe(checker, decl, symbol) {
    const callable = ts.isFunctionLike(decl) && checker.getSignatureFromDeclaration(decl);
    const signature = callable
        ? checker.signatureToString(callable, decl, ts.TypeFormatFlags.NoTruncation)
        : checker.typeToString(checker.getTypeAtLocation(decl), decl);
    return {
        name: decl.name?.getText() ?? (ts.isConstructorDeclaration(decl) ? 'constructor' : symbol?.name),
        kind: kindOf(decl),
        signature: short(signature, 700),
        documentation: symbol ? text(symbol.getDocumentationComment(checker)) : undefined,
    };
}

function describeMembers(checker, decl) {
    if (!ts.isClassDeclaration(decl) && !ts.isInterfaceDeclaration(decl)) return;
    const members = [];
    function add(member) {
        const flags = ts.getCombinedModifierFlags(member);
        if (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return;
        if (member.name && ts.isPrivateIdentifier(member.name)) return;
        members.push({
            ...describe(checker, member, member.name && checker.getSymbolAtLocation(member.name)),
            ...(ts.isParameter(member) && { kind: 'PropertyDeclaration' }),
            ...(flags & ts.ModifierFlags.Static && { static: true }),
            ...(flags & ts.ModifierFlags.Readonly && { readonly: true }),
        });
    }
    for (const member of decl.members) {
        add(member);
        // A private constructor can still publish fields on the instance returned by a factory.
        if (ts.isConstructorDeclaration(member)) {
            for (const parameter of member.parameters)
                if (ts.isParameterPropertyDeclaration(parameter, member)) add(parameter);
        }
    }
    return members;
}

/** Read the public surface and call sites from the same checked symbols used for impact selection. */
export function symbolCatalog(root, graph, importMap) {
    const { modules, checker } = graph;
    const actual = (symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
    const entries = new Map();
    const publicNames = new Map();
    for (const [entry, path] of Object.entries(importMap)) {
        if (!entry.startsWith('@forge/') || entry.endsWith('/')) continue;
        const module = modules.get(toPosixPath(relative(root, resolve(root, path))));
        if (!module?.exports) continue;
        const exported = [];
        for (const [name, { symbol }] of module.exports) {
            const target = actual(symbol);
            const decl = target.declarations?.[0];
            if (!decl) continue;
            const typeOnly = !(target.flags & ts.SymbolFlags.Value) || !!checker.getTypeOnlyAliasDeclaration(symbol);
            const item = { name, typeOnly, kind: kindOf(decl), ...position(root, decl) };
            exported.push({ item, target, decl });
            if (!publicNames.has(target)) publicNames.set(target, []);
            publicNames.get(target).push({ entry, name, typeOnly });
        }
        entries.set(entry, exported);
    }

    const declarations = [];
    const visited = new Map();
    for (const mod of modules.values()) {
        if (!mod.exports) continue;
        for (const [alias, { symbol }] of mod.exports) {
            const target = actual(symbol);
            const decl = target.declarations?.[0];
            if (!decl) continue;
            if (visited.has(target)) {
                visited.get(target).add(alias);
                continue;
            }
            const point = position(root, decl);
            if (!modules.has(point.file)) continue;
            const info = { name: target.name, kind: kindOf(decl), ...point, public: publicNames.get(target) ?? [] };
            const aliases = new Set([target.name, alias]);
            visited.set(target, aliases);
            declarations.push({ info, target, aliases });
        }
    }
    const matches = (query) => declarations.filter((decl) => decl.aliases.has(query));
    function definition(file, name) {
        const binding = modules.get(file)?.exports?.get(name);
        if (!binding) return;
        const target = actual(binding.symbol);
        return declarations.find((entry) => entry.target === target)?.info;
    }

    function references(symbols, examplesOnly) {
        const found = [];
        for (const mod of modules.values()) {
            if (!mod.uses) continue;
            const lines = new Set();
            for (const { node, symbol } of mod.uses) {
                const target = actual(symbol);
                if (!symbols.has(target)) continue;
                const point = position(root, node);
                if (lines.has(point.line)) continue;
                lines.add(point.line);
                const test = mod.file.startsWith('tests/') && mod.file.endsWith('.test.ts');
                if (examplesOnly && !test && mod.file.startsWith('assets/forge/')) continue;
                const start = mod.tree.getLineStarts()[point.line - 1];
                const end = mod.tree.getLineStarts()[point.line] ?? mod.tree.text.length;
                found.push({
                    ...point,
                    symbol: target.name,
                    text: short(mod.tree.text.slice(start, end).trim(), 220),
                    ...(test && { run: 'npm run forge -- test ' + mod.file }),
                });
            }
        }
        return found.sort((a, b) => Number(!!b.run) - Number(!!a.run));
    }

    function search(command, query, diagnostics) {
        const examplesOnly = command === 'examples';
        const exact = matches(query);
        const results = exact.length
            ? exact
            : declarations.filter((d) =>
                  [...d.aliases].some((name) => name.toLowerCase().includes(query.toLowerCase())),
              );
        if (!results.length)
            diagnostics.push(createDiagnostic('FORGE_SYMBOL_UNKNOWN', 'No exported symbol matches ' + query));
        const selected = results.slice(0, 32);
        const refs = references(new Set(selected.map((row) => row.target)), examplesOnly);
        if (examplesOnly && selected.length && !refs.length)
            diagnostics.push(createDiagnostic('FORGE_EXAMPLE_NONE', 'No test or application usage found for ' + query));
        return {
            query,
            total: results.length,
            symbols: selected.map((d) => d.info),
            referenceCount: refs.length,
            [examplesOnly ? 'examples' : 'references']: refs.slice(0, examplesOnly ? 12 : 40),
        };
    }

    function api(query, diagnostics) {
        if (!query) return { entries: [...entries].map(([entry, items]) => ({ entry, count: items.length })) };
        const records = [];
        for (const [entry, items] of entries) {
            for (const { item, decl, target } of items) {
                const exact = query === item.name || query === entry + '#' + item.name;
                if (!exact && entry !== query) continue;
                records.push({
                    entry,
                    ...describe(checker, decl, target),
                    ...item,
                    ...(exact && { members: describeMembers(checker, decl) }),
                });
            }
        }
        if (!records.length)
            diagnostics.push(
                createDiagnostic('FORGE_API_UNKNOWN', 'No public Forge export matches ' + query, {
                    hint: 'Run forge api to list public entry points.',
                }),
            );
        return { query, exports: records };
    }
    const surface = () =>
        [...entries].map(([entry, items]) => ({
            entry,
            exports: items
                .filter(({ item }) => !item.typeOnly)
                .map(({ item }) => item.name)
                .sort(),
            types: items
                .filter(({ item }) => item.typeOnly)
                .map(({ item }) => item.name)
                .sort(),
        }));
    return { matches, search, api, definition, surface };
}
