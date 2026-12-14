import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { frameworkTests, frameworkHelpers } from './framework-tests.mjs';
import { inspectAliasConfig } from './module-resolution.mjs';
import { readOptional, sha256 } from './upgrade-files.mjs';

const mapFile = 'import-map.json';
const tsFile = 'tsconfig.json';
const entriesOf = (map) => Object.entries(map).filter(([alias]) => alias.startsWith('@forge/'));
const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function parse(file, bytes) {
    const source = bytes.toString('utf8');
    if (file !== tsFile) return JSON.parse(source);
    const result = ts.parseConfigFileTextToJson(file, source);
    if (result.error)
        throw Error('Invalid ' + file + ': ' + ts.flattenDiagnosticMessageText(result.error.messageText, ' '));
    return result.config;
}

function select(config, path) {
    let node = config;
    for (const name of path) {
        if (!object(node)) throw Error('Expected an object at ' + path.join('.'));
        if (!Object.hasOwn(node, name)) return {};
        node = node[name];
    }
    if (!object(node)) throw Error('Expected an alias map at ' + path.join('.'));
    return node;
}

// Insert only the missing properties. Existing project comments, key order and custom values stay intact.
function insert(file, before, path, values) {
    const source = before.toString('utf8');
    const tree = ts.parseJsonText(file, source);
    let node = tree.statements[0].expression;
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const pad = source.match(/\n([ \t]+)"/)?.[1] ?? '  ';
    let indent = '',
        depth = 0;
    while (depth < path.length) {
        const matches = node.properties.filter((prop) => prop.name.text === path[depth]);
        if (!matches.length) break;
        if (matches.length > 1) throw Error('Duplicate configuration section ' + path[depth]);
        node = matches[0].initializer;
        indent += pad;
        depth++;
    }
    const keys = node.properties.map((prop) => prop.name.text);
    if (new Set(keys).size !== keys.length) throw Error('Duplicate keys in ' + file);
    for (const name of path.slice(depth).toReversed()) values = { [name]: values };
    function properties(data, base) {
        return Object.entries(data)
            .map(([key, value]) => {
                const text = object(value)
                    ? '{' + newline + properties(value, base + pad) + newline + base + '}'
                    : JSON.stringify(value);
                return base + JSON.stringify(key) + ': ' + text;
            })
            .join(',' + newline);
    }
    const index = node.getStart(tree) + 1;
    const suffix = node.properties.length ? ',' : newline + indent;
    const after = Buffer.from(
        source.slice(0, index) + newline + properties(values, indent + pad) + suffix + source.slice(index),
    );
    parse(file, after);
    return after;
}

function aliases(root, map) {
    return Object.fromEntries(
        entriesOf(map)
            .filter(([, path]) => typeof path === 'string')
            .map(([alias, path]) => [alias, toPosixPath(relative(root, resolve(root, path)))]),
    );
}

function typeMappings(root, bytes) {
    const config = parse(tsFile, bytes);
    select(config, ['compilerOptions', 'paths']);
    return inspectAliasConfig(root, config);
}

export async function planAliases(root, target, contents, writes, summary, diagnostics) {
    const incoming = await readOptional(root, mapFile);
    const source = incoming ? select(parse(mapFile, incoming), ['imports']) : {};
    const current = await readOptional(target, mapFile);
    const imports = current ? select(parse(mapFile, current), ['imports']) : {};
    const before = aliases(target, imports);
    const after = { ...before };
    const expected = new Map();
    if (!entriesOf(source).length) return { before, after, expected };
    const types = await readOptional(root, tsFile);
    const upstream = types && select(parse(tsFile, types), ['compilerOptions', 'paths']);
    const targetTypes = await readOptional(target, tsFile);
    if (!current || !targetTypes)
        throw Error('Restore missing ' + (!current ? mapFile : tsFile) + ' before migrating aliases');
    const { paths, issue, inherited } = typeMappings(target, targetTypes);
    const required = new Map();
    const mapAdds = {},
        pathAdds = {};
    for (const [alias, value] of entriesOf(source)) {
        if (typeof value !== 'string') throw Error('Invalid source alias: ' + alias);
        const folder = alias.endsWith('/');
        const logical = toPosixPath(relative(root, resolve(root, value)));
        const wildcard = folder ? '*' : '';
        const key = alias + wildcard;
        const mapping = [value + wildcard];
        required.set(key, mapping);
        if (
            !value.startsWith('./assets/forge/') ||
            !logical.startsWith('assets/forge/') ||
            (folder
                ? !value.endsWith('/') || ![...contents.keys()].some((file) => file.startsWith(logical + '/'))
                : !logical.endsWith('.ts') || !contents.has(logical)) ||
            (upstream && JSON.stringify(upstream[key]) !== JSON.stringify(mapping))
        )
            throw Error('Invalid source alias or TypeScript mirror: ' + alias);
        const conflicts = [];
        if (Object.hasOwn(imports, alias) && imports[alias] !== value) conflicts.push(mapFile);
        if (Object.hasOwn(paths, key) && JSON.stringify(paths[key]) !== JSON.stringify(mapping)) conflicts.push(tsFile);
        if (conflicts.length) {
            for (const file of conflicts)
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_UPGRADE_ALIAS_CONFLICT',
                        'Custom mapping for ' + alias + ' conflicts with ' + value,
                        { file, hint: 'Resolve the alias manually before upgrading.' },
                    ),
                );
            continue;
        }
        if (!Object.hasOwn(imports, alias)) mapAdds[alias] = value;
        if (!Object.hasOwn(paths, key)) pathAdds[key] = mapping;
        after[alias] = logical;
    }
    const missing = Object.keys(pathAdds);
    if (issue || (inherited && missing.length)) {
        diagnostics.push(
            createDiagnostic(
                'FORGE_UPGRADE_ALIAS_CONFLICT',
                issue ?? 'Adding local paths would hide inherited TypeScript aliases.',
                {
                    file: tsFile,
                    hint:
                        'Use the project root as resolution base and manually merge ' +
                        (missing.length ? missing.join(', ') : 'the framework aliases') +
                        '.',
                },
            ),
        );
        return { before, after: before, expected };
    }
    for (const [file, bytes, path, values] of [
        [mapFile, current, ['imports'], mapAdds],
        [tsFile, targetTypes, ['compilerOptions', 'paths'], pathAdds],
    ]) {
        if (!Object.keys(values).length) {
            expected.set(file, bytes);
            continue;
        }
        const next = insert(file, bytes, path, values);
        const output = select(parse(file, next), path);
        for (const [key, value] of Object.entries(values)) {
            if (JSON.stringify(output[key]) !== JSON.stringify(value)) throw Error('Alias migration failed for ' + key);
            summary.migrations.push({ file, section: path.join('.'), key, value });
        }
        writes.push({ file, before: bytes, after: next });
        expected.set(file, next);
    }
    // A parent configuration can change independently while project files are being installed.
    function verify() {
        const current = typeMappings(target, expected.get(tsFile));
        if (current.issue) throw Error('Alias integrity check failed: ' + current.issue);
        for (const [key, value] of required)
            if (JSON.stringify(current.paths[key]) !== JSON.stringify(value))
                throw Error('Alias integrity check failed: ' + key);
    }
    return { before, after, expected, verify };
}

// Project-owned files remain advisory even if their bytes match an earlier template.
export async function projectAdvice(root, target) {
    const advice = [];
    const pkg = await readOptional(root, 'package.json');
    if (pkg) {
        const source = parse('package.json', pkg);
        const dest = await readOptional(target, 'package.json');
        const custom = dest ? parse('package.json', dest) : {};
        for (const field of ['engines', 'scripts', 'dependencies', 'devDependencies']) {
            const keys = Object.keys(source[field] ?? {}).filter(
                (name) => custom[field]?.[name] !== source[field][name],
            );
            if (keys.length) advice.push({ file: 'package.json', section: field, keys });
        }
    }
    const project = await readOptional(target, 'forge.config.json');
    const template = project && parse('forge.config.json', project).template;
    for (const file of [
        'assets/boot/GameRoot.ts',
        'assets/boot/Project.ts',
        ...[...frameworkTests, ...frameworkHelpers].map((name) => 'tests/' + name),
    ]) {
        const starter = file === 'assets/boot/Project.ts' && ['blank', 'puzzle', 'courier'].includes(template);
        const source = await readOptional(root, starter ? 'templates/base/' + file : file);
        if (!source) continue;
        const dest = await readOptional(target, file);
        const normalized = (bytes) =>
            sha256(
                file,
                file === 'assets/boot/Project.ts'
                    ? Buffer.from(bytes.toString('utf8').replace(/export const savePrefix\s*=\s*'[^']+';/, ''))
                    : bytes,
            );
        if (dest && normalized(source) === normalized(dest)) continue;
        advice.push({ file, action: dest ? 'review' : 'missing' });
    }
    return advice;
}
