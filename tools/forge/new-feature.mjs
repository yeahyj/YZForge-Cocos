import { glob, lstat, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';
import { createCliReport, createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { describeFeature, registerFeature, renderFeatureScripts } from './feature-templates.mjs';
import { formatWithPrettier } from './format.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { createClient } from './mcp.mjs';
import { ccclassDecorators, createSourceWorkspace } from './module-resolution.mjs';
import { createAsset, execute, serializeViewPrefab } from './ui-scaffold.mjs';
import { createDeclarationReader } from './view-declarations.mjs';

const inspect = async (path) =>
    lstat(path).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
const conflict = (file, message) => createDiagnostic('FORGE_NEW_CONFLICT', message, { file });

async function checkPaths(root, files, diagnostics) {
    const folders = new Set();
    const checked = new Set();
    for (const { path, action } of files) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join('/');
            if (checked.has(dir)) continue;
            checked.add(dir);
            const existing = await inspect(resolve(root, dir));
            if (existing?.isDirectory()) continue;
            if (!existing && dir.startsWith('assets/') && i >= 4 && !(await inspect(resolve(root, dir + '.meta'))))
                folders.add(dir);
            else
                diagnostics.push(
                    conflict(
                        dir,
                        'Expected an ordinary project directory. Resolve missing roots, symlinks and orphan metadata.',
                    ),
                );
        }
        const existing = await inspect(resolve(root, path));
        if (action === 'register') {
            if (!existing?.isFile()) diagnostics.push(conflict(path, 'Missing or unsafe bundle installer.'));
        } else {
            if (existing) diagnostics.push(conflict(path, 'Destination already exists.'));
            if (path.startsWith('assets/') && (await inspect(resolve(root, path + '.meta'))))
                diagnostics.push(conflict(path + '.meta', 'Destination metadata already exists.'));
        }
    }
    files.unshift(...Array.from(folders, (path) => ({ path, action: 'folder' })));
}

async function checkKeys(root, spec, diagnostics) {
    const keys = new Map([
        ['defineViewKey', spec.id],
        ['defineAssetKey', spec.assetId],
    ]);
    const paths = [];
    for await (const path of glob('assets/code/**/*.ts', { cwd: root })) paths.push(path);
    const config = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile).config;
    const program = await createSourceWorkspace().program(
        paths.map((path) => resolve(root, path)),
        [],
        {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            baseUrl: root,
            paths: config?.compilerOptions?.paths,
            target: ts.ScriptTarget.ESNext,
            noLib: true,
            types: [],
        },
    );
    const { declarationOf, literal } = createDeclarationReader(program.getTypeChecker());
    for (const path of paths) {
        const tree = program.getSourceFile(resolve(root, path));
        const check = (arg, key) => {
            if (key && literal(arg) === key) diagnostics.push(conflict(toPosixPath(path), 'Already declared: ' + key));
        };
        for (const decorator of ccclassDecorators(tree)) {
            check(ts.skipOuterExpressions(decorator.expression).arguments?.[0], spec.registeredName);
        }
        function visit(node) {
            if (ts.isCallExpression(node)) {
                const target = ts.skipOuterExpressions(node.expression);
                const name = declarationOf(target)?.name?.text ?? target.name?.text ?? target.text;
                check(node.arguments[0], keys.get(name));
            }
            ts.forEachChild(node, visit);
        }
        visit(tree);
    }
}

async function planFeature(root, project, spec, diagnostics) {
    const scripts = renderFeatureScripts(spec);
    const files = Array.from(scripts.keys(), (path) => ({ path, action: 'create' }));
    if (spec.entry) files.push({ path: spec.prefab, action: 'prefab' }, { path: spec.entry, action: 'register' });
    if (
        project.layout?.features?.['assets/code/' + spec.domain] !== 'code-' + spec.domain ||
        (spec.entry && project.layout?.resourceBundles?.['assets/res/' + spec.domain] !== 'res-' + spec.domain)
    )
        diagnostics.push(conflict('forge.config.json', 'Expected matching feature and resource bundle directories.'));
    await checkPaths(root, files, diagnostics);
    let original;
    if (spec.entry) {
        const staging = '.forge-new-' + spec.domain + '.tmp';
        if (await inspect(resolve(root, staging)))
            diagnostics.push(
                conflict(staging, 'Another installer update is in progress or an interrupted staging file remains.'),
            );
        await checkKeys(root, spec, diagnostics);
        if (!diagnostics.some((d) => d.file === spec.entry)) {
            original = await readFile(resolve(root, spec.entry), 'utf8');
            try {
                scripts.set(spec.entry, registerFeature(spec, original));
            } catch (error) {
                diagnostics.push(conflict(spec.entry, error.message));
            }
        }
    }
    for (const [file, script] of scripts) {
        const formatted = await formatWithPrettier(script, resolve(root, file));
        if (formatted.trimEnd().split('\n').length > 500)
            diagnostics.push(conflict(file, 'Generated script would exceed the 500-line limit.'));
        scripts.set(file, formatted);
    }
    return { files, scripts, original };
}

async function deleteOwnedAsset(client, path, uuid) {
    const deleted = await execute(
        client,
        'editor',
        `async function run({args}){
        const info=await Editor.Message.request('asset-db','query-asset-info',args.url);
        if(!info || info.uuid!==args.uuid)throw Error('Asset identity changed at '+args.url);
        await Editor.Message.request('asset-db','delete-asset',args.url);
        return !(await Editor.Message.request('asset-db','query-asset-info',args.url));
    }`,
        { url: 'db://' + path, uuid },
    );
    if (deleted !== true) throw Error('AssetDB could not delete ' + path);
}

async function refresh(client, path) {
    await execute(
        client,
        'editor',
        `async function run({args}){
        await Editor.Message.request('asset-db','refresh-asset',args.url);
        return true;
    }`,
        { url: 'db://' + path },
    );
}

async function requireSame(path, text) {
    if (!(await inspect(path))?.isFile() || (await readFile(path, 'utf8')) !== text)
        throw Error('File changed: ' + path);
}

// Stage outside assets, so Creator never imports a partial script. The exclusive staging file
// serializes competing generator updates to the same entry without touching its existing .meta.
async function updateInstaller(root, spec, expected, source) {
    const path = resolve(root, spec.entry);
    const staging = resolve(root, '.forge-new-' + spec.domain + '.tmp');
    const handle = await open(staging, 'wx');
    try {
        try {
            await handle.writeFile(source);
        } finally {
            await handle.close();
        }
        await requireSame(path, expected);
        await rename(staging, path);
    } catch (error) {
        await unlink(staging);
        throw error;
    }
}

async function verifyFeature(root, project, spec, files) {
    if (!spec.entry) return;
    const audit = await auditGameBindings(root, project.gameBindings, undefined, project.layout);
    const view = audit.declarations.get(spec.id);
    const paths = new Set(files.map((file) => file.path));
    const errors = audit.diagnostics.filter(
        (d) => paths.has(d.file) || paths.has(d.assetPath) || d.message.includes(spec.id),
    );
    if (errors.length) throw Error(errors.map((d) => d.code + ' ' + d.message).join('\n'));
    if (
        !view ||
        view.tests.length !== 1 ||
        view.tests[0] !== spec.test ||
        !['source', 'entry', 'registeredName', 'binding', 'prefab'].every((key) => view[key] === spec[key])
    )
        throw Error('Could not verify the registered view, binding and tests for ' + spec.id);
}

async function applyPlan(root, project, spec, plan, connect, diagnostics, summary) {
    const undo = [];
    let current;
    try {
        const client = connect(root);
        await client.call('get_project_info');
        for (const { path, action } of plan.files) {
            current = path;
            const target = resolve(root, path);
            let source = plan.scripts.get(path);
            if (action === 'register') {
                await updateInstaller(root, spec, plan.original, source);
                undo.push({
                    path,
                    run: async () => {
                        await updateInstaller(root, spec, source, plan.original);
                        await refresh(client, path);
                        await requireSame(target, plan.original);
                    },
                });
                await refresh(client, path);
            } else if (path === spec.test) {
                await writeFile(target, source, { flag: 'wx' });
                undo.push({
                    path,
                    run: async () => {
                        await requireSame(target, source);
                        await unlink(target);
                    },
                });
            } else {
                if (action === 'folder') source = null;
                if (action === 'prefab') source = await serializeViewPrefab(client, spec, spec.controls);
                if ((await inspect(target)) || (await inspect(target + '.meta')))
                    throw Error('Destination appeared: ' + path);
                const uuid = await createAsset(client, path, source);
                if (typeof uuid !== 'string' || !uuid) throw Error('Creator did not return a UUID for ' + path);
                const metadata = await readFile(target + '.meta', 'utf8').catch(() => null);
                undo.push({
                    path,
                    run: async () => {
                        if (metadata !== null) await requireSame(target + '.meta', metadata);
                        if (action === 'folder') {
                            if (!(await inspect(target))?.isDirectory() || (await readdir(target)).length)
                                throw Error('Folder is no longer empty.');
                        } else await requireSame(target, source);
                        await deleteOwnedAsset(client, path, uuid);
                    },
                });
                if (action !== 'folder') await requireSame(target, source);
                if (!metadata || JSON.parse(metadata).uuid !== uuid) throw Error('Metadata mismatch for ' + path);
            }
        }
        await verifyFeature(root, project, spec, plan.files);
        for (const [path, source] of plan.scripts) await requireSame(resolve(root, path), source);
        summary.written = true;
    } catch (error) {
        diagnostics.push(
            createDiagnostic('FORGE_NEW_WRITE', error.message, {
                file: current,
                hint: 'Run forge doctor --editor and review the plan before retrying.',
            }),
        );
        summary.rolledBack = [];
        for (const { path, run } of undo.toReversed()) {
            try {
                await run();
                summary.rolledBack.push(path);
            } catch (cause) {
                diagnostics.push(
                    createDiagnostic('FORGE_NEW_ROLLBACK', cause.message, {
                        file: path,
                        hint: 'Inspect summary.retained in Creator. Automatic rollback could not safely finish.',
                    }),
                );
                // Registration is the final write. An edited installer may still import this entire slice.
                if (path === spec.entry) break;
            }
        }
        summary.retained = undo.map(({ path }) => path).filter((path) => !summary.rolledBack.includes(path));
    }
}

/** Preview is completely local. Only the explicit write path connects to the verified project. */
export async function generateFeature(root, project, args, flags = {}, connect = createClient) {
    let spec;
    try {
        spec = describeFeature(args, flags);
    } catch (error) {
        return createCliReport('new', [createDiagnostic('FORGE_CLI_ARGS', error.message)]);
    }
    const diagnostics = [];
    const plan = await planFeature(root, project, spec, diagnostics);
    const summary = {
        kind: spec.kind,
        id: spec.id,
        domain: spec.domain,
        store: spec.store,
        dryRun: !flags.write,
        written: false,
        files: plan.files.map((file) =>
            file.action === 'register' || file.path === spec.test ? file : { ...file, meta: file.path + '.meta' },
        ),
        ...(spec.entry && {
            layer: spec.layer,
            registration: { entry: spec.entry, declaration: spec.declaration, key: spec.key, contract: spec.contract },
            prefab: spec.prefab,
            assetId: spec.assetId,
        }),
        tests: [spec.test],
        next: flags.write
            ? ['npm run generate', 'npm run verify']
            : [
                  'npm run forge -- doctor --editor',
                  'npm run forge -- new ' +
                      args.join(' ') +
                      (flags.layer ? ' --layer ' + flags.layer : '') +
                      ' --write',
              ],
    };
    if (flags.write && !diagnostics.length) {
        await applyPlan(root, project, spec, plan, connect, diagnostics, summary);
    }
    if (diagnostics.length) summary.next = [];
    return createCliReport('new', diagnostics, summary);
}
