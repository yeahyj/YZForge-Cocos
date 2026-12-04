import { glob, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import ts from 'typescript';
import { readNodeBindings, validateNodeBindings } from './node-bindings.mjs';
import { validatePrefabRoles } from './prefab-roles.mjs';
import { compileViewBindings, readViewBindingSchema } from './view-bindings.mjs';
import { validateBlueprint } from './blueprint.mjs';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { decodeUuid, encodeUuid } from './prefab-parser.mjs';

function requiredBindings(file, source) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const bindings = [];
    function visit(call) {
        if (
            ts.isCallExpression(call) &&
            ts.isPropertyAccessExpression(call.expression) &&
            call.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
            ['resolveBoundNode', 'resolveBoundComponent'].includes(call.expression.name.text) &&
            call.arguments[0] &&
            ts.isStringLiteralLike(call.arguments[0])
        ) {
            const pos = tree.getLineAndCharacterOfPosition(call.arguments[0].getStart(tree));
            bindings.push({
                path: call.arguments[0].text,
                type:
                    call.expression.name.text === 'resolveBoundComponent'
                        ? call.arguments[1]?.getText(tree)
                        : undefined,
                line: pos.line + 1,
                column: pos.character + 1,
            });
        }
        ts.forEachChild(call, visit);
    }
    visit(tree);
    return bindings;
}

function auditAuthoredAccess(root, file, tree) {
    const diagnostics = [];
    const engineNamespaces = new Set();
    const report = (name) => {
        const { line, character } = tree.getLineAndCharacterOfPosition(name.getStart(tree));
        diagnostics.push(
            createDiagnostic(
                'FORGE_BINDING_UNTYPED',
                'Use a generated binding for authored children or an explicit runtime slot for dynamic children',
                { root, file, line: line + 1, column: character + 1 },
            ),
        );
    };
    for (const declaration of tree.statements) {
        if (!ts.isImportDeclaration(declaration) || declaration.moduleSpecifier.text !== 'cc') continue;
        const bindings = declaration.importClause?.namedBindings;
        if (!bindings) continue;
        if (ts.isNamespaceImport(bindings)) engineNamespaces.add(bindings.name.text);
        else
            for (const imported of bindings.elements) {
                if ((imported.propertyName ?? imported.name).text === 'find') report(imported.name);
            }
    }
    const methods = new Set([
        'getChildByName',
        'getChildByPath',
        'resolveBoundNode',
        'resolveBoundComponent',
        'resolveOptionalNode',
    ]);
    function visit(node) {
        const callee = ts.isCallExpression(node) ? node.expression : undefined;
        const name =
            callee &&
            (ts.isPropertyAccessExpression(callee) ? callee.name : ts.isIdentifier(callee) ? callee : undefined);
        if (name && (methods.has(name.text) || name.text === 'lobbyNode' || name.text === 'lobbyText')) report(name);
        if (
            ts.isPropertyAccessExpression(node) &&
            node.name.text === 'find' &&
            ts.isIdentifier(node.expression) &&
            engineNamespaces.has(node.expression.text)
        )
            report(node.name);
        ts.forEachChild(node, visit);
    }
    visit(tree);
    return diagnostics;
}

export async function auditGameBindings(root, manifest) {
    const diagnostics = [];
    let blueprints = 0,
        components = 0,
        paths = 0;
    for await (const path of glob('ui-blueprints/**/*.ui.json', { cwd: root })) {
        const file = resolve(root, path);
        blueprints++;
        try {
            diagnostics.push(
                ...validateBlueprint(JSON.parse(await readFile(file, 'utf8')), { root, file }).diagnostics,
            );
        } catch (err) {
            diagnostics.push(
                createDiagnostic('FORGE_BLUEPRINT_INVALID', err.message, { root, file, line: 1, column: 1 }),
            );
        }
    }
    const schema = await readViewBindingSchema(root, manifest);
    const generated = await compileViewBindings(root, manifest);
    diagnostics.push(...generated.diagnostics);
    const roles = manifest.roles ? JSON.parse(await readFile(resolve(root, manifest.roles), 'utf8')) : {};
    const generatedSources = new Set(Object.values(schema).map((spec) => spec.target));
    const scriptNames = new Map();
    const scripts = new Map();
    for await (const path of glob(manifest.scripts, { cwd: root })) {
        const file = resolve(root, path);
        const source = await readFile(file, 'utf8');
        const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        if (manifest.schema && !generatedSources.has(toPosixPath(path))) {
            diagnostics.push(...auditAuthoredAccess(root, file, tree));
        }
        if (!source.includes('@ccclass(')) continue;
        const uuid = JSON.parse(await readFile(file + '.meta', 'utf8')).uuid;
        const registered = tree.statements.find(
            (n) =>
                ts.isClassDeclaration(n) &&
                ts
                    .getDecorators(n)
                    ?.some(
                        (d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(tree) === 'ccclass',
                    ),
        );
        const decorator =
            registered &&
            ts
                .getDecorators(registered)
                ?.find((d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(tree) === 'ccclass')
                ?.expression;
        const arg = decorator?.arguments?.[0];
        const className = arg && ts.isStringLiteralLike(arg) ? arg.text : registered?.name?.text;
        const base = registered?.heritageClauses
            ?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)
            ?.types[0]?.expression.getText(tree);
        if (className) scriptNames.set(encodeUuid(uuid), className);
        const sourcePath = toPosixPath(path);
        const spec = schema[sourcePath];
        if (!spec && /extends\s+\w+Binding\b/.test(source))
            diagnostics.push(
                createDiagnostic('FORGE_BINDING_NOT_DECLARED', 'Missing binding schema for ' + sourcePath, {
                    root,
                    file,
                    line: 1,
                    column: 1,
                }),
            );
        const bindings = requiredBindings(file, source);
        if (spec) {
            if (base !== spec.class + 'Binding')
                diagnostics.push(
                    createDiagnostic('FORGE_BINDING_NOT_CONNECTED', 'Component must use ' + spec.class + 'Binding', {
                        root,
                        file,
                        line: 1,
                        column: 1,
                    }),
                );
            const output = resolve(root, spec.target);
            const emitted = await readFile(output, 'utf8').catch((e) => {
                if (e.code === 'ENOENT') return '';
                throw e;
            });
            const locations = requiredBindings(output, emitted);
            for (const field of Object.values(spec.fields)) {
                const type = field.type === 'Node' ? undefined : field.type;
                const position = locations.find((v) => v.path === field.path && v.type === type);
                bindings.push({
                    file: output,
                    path: field.path,
                    type,
                    line: position?.line ?? 1,
                    column: position?.column ?? 1,
                });
            }
        }
        const isView = ['ForgeView', 'LobbyViewBase', 'BattleViewBase'].includes(spec?.base ?? base);
        scripts.set(uuid, { file, bindings, className, isView });
    }
    const prefabs = new Map();
    const scriptTypes = new Map(Array.from(scripts, ([uuid, s]) => [basename(s.file, '.ts'), uuid]));
    for await (const path of glob(manifest.assets, { cwd: root })) {
        const file = resolve(root, path);
        const records = JSON.parse(await readFile(file, 'utf8'));
        const uuid = JSON.parse(await readFile(file + '.meta', 'utf8')).uuid;
        prefabs.set(uuid, { path, records });
        const authored = roles[toPosixPath(path)];
        if (authored) diagnostics.push(...validatePrefabRoles(root, path, records, authored, scriptNames));
        if (manifest.roles)
            for (const record of records) {
                const script = scripts.get(decodeUuid(record.__type__));
                if (script?.isView && !authored?.[script.className])
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_PREFAB_ROLE_MISSING',
                            script.className + ' requires an authored view role contract',
                            { root, file, line: 1, column: 1 },
                        ),
                    );
                if (
                    Object.keys(record).some((key) => key.startsWith('_bind')) ||
                    record.propertyPath?.some((key) => typeof key === 'string' && key.startsWith('_bind'))
                )
                    diagnostics.push(
                        createDiagnostic('FORGE_PREFAB_RETIRED_BINDING', 'Retired binding field in ' + path, {
                            root,
                            file,
                            line: 1,
                            column: 1,
                        }),
                    );
            }
    }
    const nodes = await readNodeBindings(root, manifest);
    diagnostics.push(...validateNodeBindings(root, nodes, prefabs));
    if (!scripts.size || !prefabs.size)
        diagnostics.push(
            createDiagnostic(
                'FORGE_BINDING_INPUT_EMPTY',
                'Configured script and serialized asset globs must both produce inputs',
                { root, file: resolve(root, 'forge.config.json') },
            ),
        );
    const expected = manifest.expected ? JSON.parse(await readFile(resolve(root, manifest.expected), 'utf8')) : {};
    for (const [file, uuid] of Object.entries(expected)) {
        if (toPosixPath(prefabs.get(uuid)?.path ?? '') !== file)
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BINDING_ASSET_MISSING',
                    'Configured binding asset was omitted or changed UUID: ' + file,
                    { root, file: resolve(root, file) },
                ),
            );
    }
    function childAt(records, parent, name) {
        for (const ref of parent?._children ?? []) {
            const node = records[ref.__id__];
            if (node?._name === name) return { node, records };
            const info = records[node?._prefab?.__id__];
            const instance = records[info?.instance?.__id__];
            if (!instance) continue;
            const source = prefabs.get(decodeUuid(info.asset?.__uuid__))?.records;
            const nested = source?.[source[0].data.__id__];
            const rename = instance.propertyOverrides
                .map((r) => records[r.__id__])
                .find((r) => r.propertyPath[0] === '_name' && records[r.targetInfo.__id__].localID[0] === info.fileId);
            if (nested && (rename?.value ?? nested._name) === name) return { node: nested, records: source };
        }
    }
    for (const { path, records } of prefabs.values()) {
        for (const node of records) {
            if (node.__type__ !== 'cc.Node') continue;
            for (const ref of node._components ?? []) {
                const script = scripts.get(decodeUuid(records[ref.__id__]?.__type__));
                if (!script) continue;
                components++;
                for (const binding of script.bindings) {
                    paths++;
                    let target = { node, records };
                    for (const segment of binding.path.split('/').filter(Boolean)) {
                        target = target && childAt(target.records, target.node, segment);
                    }
                    const type =
                        binding.type &&
                        (scriptTypes.get(binding.type) ??
                            (binding.type.includes('.') ? binding.type : 'cc.' + binding.type));
                    if (
                        !target ||
                        (type &&
                            !target.node._components?.some(
                                (c) => decodeUuid(target.records[c.__id__]?.__type__) === type,
                            ))
                    ) {
                        diagnostics.push(
                            createDiagnostic(
                                'FORGE_PREFAB_BINDING_MISSING',
                                `${node._name}: missing ${binding.type ?? 'Node'} at "${binding.path}"`,
                                {
                                    root,
                                    file: binding.file ?? script.file,
                                    assetPath: toPosixPath(path),
                                    line: binding.line,
                                    column: binding.column,
                                },
                            ),
                        );
                    }
                }
            }
        }
    }
    return {
        diagnostics,
        metrics: {
            blueprints,
            components,
            paths,
            generatedClasses: generated.summary.classes,
            generatedFields: generated.summary.fields,
            authoredViewRoles: Object.keys(roles).length,
            relativeAnchors: Object.values(nodes).reduce(
                (count, g) =>
                    count +
                    Object.values(g.fields).reduce(
                        (n, f) => n + Object.values(f.anchors ?? {}).reduce((total, refs) => total + refs.length, 0),
                        0,
                    ),
                0,
            ),
        },
    };
}
