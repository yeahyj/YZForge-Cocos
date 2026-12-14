import ts from 'typescript';

const prefix = '/assets/forge/';

// Use the same virtual paths for both snapshots. Never load a target tsconfig, its plugins or user code.
function declarationMap(files, aliases) {
    const sources = new Map();
    for (const [file, bytes] of files)
        if (file.startsWith('assets/forge/') && file.endsWith('.ts')) sources.set('/' + file, bytes.toString('utf8'));
    const result = new Map();
    const entries = Object.entries(aliases).filter(([name, file]) => !name.endsWith('/') && sources.has('/' + file));
    if (!entries.length) return result;
    const options = {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ESNext,
        allowImportingTsExtensions: true,
        baseUrl: '/',
        strict: true,
        types: [],
        lib: ['lib.es2022.d.ts'],
        skipLibCheck: true,
        declaration: true,
        emitDeclarationOnly: true,
        removeComments: true,
        paths: Object.fromEntries(entries.map(([name, file]) => [name, [file]])),
    };
    const host = ts.createCompilerHost(options, true);
    const library = ts.getDefaultLibFilePath(options).replace(/[^/\\]+$/, '');
    const standardLib = (name) => name.startsWith(library) && /^lib[\w.-]*\.d\.ts$/.test(name.slice(library.length));
    host.getCurrentDirectory = () => '/';
    host.directoryExists = (path) => path === '/' || path === '/assets' || (path + '/').startsWith(prefix);
    host.getDirectories = () => [];
    host.realpath = (name) => name;
    host.writeFile = () => {
        throw Error('Unexpected disk write during declaration analysis');
    };
    function compile(inputs, settings) {
        host.fileExists = (name) => inputs.has(name) || (standardLib(name) && ts.sys.fileExists(name));
        host.readFile = (name) => inputs.get(name) ?? (standardLib(name) ? ts.sys.readFile(name) : undefined);
        host.getSourceFile = (name, target) => {
            const code = host.readFile(name);
            if (code !== undefined) return ts.createSourceFile(name, code, target, true);
        };
        return ts.createProgram([...inputs.keys()], settings, host);
    }
    const declarations = new Map([...sources].filter(([name]) => name.endsWith('.d.ts')));
    compile(sources, options).emit(
        undefined,
        (_file, text, _bom, _error, originals) => {
            const file = originals?.[0]?.fileName;
            if (file) declarations.set(file, text);
        },
        undefined,
        true,
    );
    // Rebind emitted declarations. Implementation-only references are gone, inferred public types remain.
    const program = compile(declarations, { ...options, lib: undefined, noLib: true });
    const checker = program.getTypeChecker();
    const describe = publicSignatures(checker);
    for (const [alias, file] of entries) {
        const source = program.getSourceFile('/' + file);
        if (!source) throw Error('Cannot read public declarations for ' + alias);
        const module = checker.getSymbolAtLocation(source);
        if (!module) continue;
        for (const symbol of checker.getExportsOfModule(module)) {
            const signatures = describe(symbol);
            if (!signatures.length) throw Error('Cannot read public declaration ' + alias + '#' + symbol.name);
            result.set(alias + '#' + symbol.name, signatures);
        }
    }
    return result;
}

function isPublicMember(node) {
    return (
        !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) &&
        !(node.name && ts.isPrivateIdentifier(node.name))
    );
}

function standalone(node) {
    return (
        ts.isSourceFile(node) ||
        ts.isSourceFile(node.parent) ||
        ts.isModuleBlock(node.parent) ||
        (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent))
    );
}

// Keep one signature per symbol and follow each declaration at most once per export, even for recursive types.
function publicSignatures(checker) {
    const summaries = new Map();
    const resolve = (symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
    function summary(symbol) {
        if (summaries.has(symbol)) return summaries.get(symbol);
        const signatures = [];
        const refs = new Set();
        function collect(node) {
            if (ts.isIdentifier(node)) {
                const reference = checker.getSymbolAtLocation(node);
                if (reference) {
                    const target = resolve(reference);
                    if (target !== symbol && target.declarations?.some(standalone)) refs.add(target);
                }
            }
            ts.forEachChild(node, collect);
        }
        for (const node of symbol.declarations ?? []) {
            const tree = node.getSourceFile();
            if (!tree.fileName.startsWith(prefix)) continue;
            if (ts.isSourceFile(node)) {
                signatures.push('namespace');
                for (const item of checker.getExportsOfModule(symbol)) refs.add(resolve(item));
            } else if (ts.isClassDeclaration(node)) {
                const members = node.members.filter(isPublicMember);
                signatures.push(
                    tree.text.slice(node.getStart(tree), node.members.pos) +
                        '\n' +
                        members.map((item) => item.getText(tree)).join('\n') +
                        '\n}',
                );
                ts.forEachChild(node, (child) => {
                    if (child.pos < node.members.pos || isPublicMember(child)) collect(child);
                });
            } else {
                const kind = ts.isVariableDeclaration(node)
                    ? node.parent.flags & ts.NodeFlags.Const
                        ? 'const '
                        : node.parent.flags & ts.NodeFlags.Let
                          ? 'let '
                          : 'var '
                    : '';
                signatures.push(kind + node.getText(tree));
                collect(node);
            }
        }
        const detail = { signatures, refs };
        summaries.set(symbol, detail);
        return detail;
    }
    return (symbol) => {
        const target = resolve(symbol);
        const typeOnly = !(target.flags & ts.SymbolFlags.Value) || checker.getTypeOnlyAliasDeclaration(symbol);
        const result = [];
        const reachable = new Set([target]);
        for (const item of reachable) {
            const { signatures, refs } = summary(item);
            result.push(...signatures);
            for (const ref of refs) reachable.add(ref);
        }
        if (result.length) result[0] = (typeOnly ? 'type ' : 'value ') + result[0];
        return result;
    };
}

// Compare declarations, including overloads, public members and re-exports. Show the first changed span.
export function apiChanges(previous, incoming, aliases) {
    const added = [],
        removed = [],
        changed = [];
    const before = declarationMap(previous, aliases.before);
    const after = declarationMap(incoming, aliases.after);
    for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
        const from = before.get(name),
            to = after.get(name);
        if (!from) added.push(name);
        else if (!to) removed.push(name);
        else {
            let index = 0;
            while (index < from.length && from[index] === to[index]) index++;
            if (index === from.length && index === to.length) continue;
            const old = from[index] ?? '',
                next = to[index] ?? '';
            let start = 0;
            while (start < old.length && old[start] === next[start]) start++;
            const excerpt = (text) => text.slice(Math.max(0, start - 100), start + 200);
            changed.push({ name, before: excerpt(old), after: excerpt(next) });
        }
    }
    return { added, removed, changed };
}
