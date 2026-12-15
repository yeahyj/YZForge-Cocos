import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { auditEagerImports } from './module-cycles.mjs';
import {
    featureDomains as domainsOf,
    codeDirectories,
    layoutIssue,
    walkFiles,
    computeDirectoryBytes,
    readForgeProjectConfig,
} from './project-files.mjs';
import { ccclassDecorators, createSourceWorkspace, readProjectAliases } from './module-resolution.mjs';
import { auditBuildOutput } from './build-output-audit.mjs';
export { readForgeProjectConfig } from './project-files.mjs';
export { CHANNEL_BUDGET_PROFILES, auditBuildOutput } from './build-output-audit.mjs';

// Reverse breadth-first search keeps one shortest static path per importer, even in cycles.
function indexFeaturePaths(importsByFile, featureDomains) {
    const incoming = new Map(),
        next = new Map();
    for (const [file, edges] of importsByFile) {
        for (const edge of edges) {
            if (edge.typeOnly || edge.dynamic) continue;
            if (featureDomains.has(edge.targetDomain)) {
                next.set(file, edge);
                break;
            }
            if (!edge.target) continue;
            const sources = incoming.get(edge.target) ?? [];
            sources.push({ file, edge });
            incoming.set(edge.target, sources);
        }
    }
    for (const target of next.keys()) {
        for (const { file, edge } of incoming.get(target) ?? []) if (!next.has(file)) next.set(file, edge);
    }
    return (edge) => {
        if (edge.dynamic) return;
        const path = [];
        while (edge) {
            path.push(edge.spec);
            if (featureDomains.has(edge.targetDomain)) return path.join(' -> ');
            edge = next.get(edge.target);
        }
    };
}

/**
 * Checks core purity, business bundle boundaries, import maps and delivery budgets.
 */
export async function auditForgeProject(root = process.cwd(), options = {}) {
    const workspace = options.workspace ?? createSourceWorkspace();
    const diagnostics = [];
    const projectCfg = await readForgeProjectConfig(root);
    const channel = options.channel ?? projectCfg.channel ?? 'wechat';
    const budgetOverrides = { ...projectCfg.budgetOverrides, ...options.budgetOverrides };

    const { tsconfig, importMap } = await readProjectAliases(root, diagnostics);
    // 2. Coarse-grained code bundle physical check under assets/code/
    const codeRoot = resolve(root, 'assets/code');
    const issue = layoutIssue(projectCfg.layout);
    if (issue)
        diagnostics.push(
            createDiagnostic('FORGE_BUNDLE_LAYOUT_INVALID', issue, { root, file: resolve(root, 'forge.config.json') }),
        );
    const layout = issue ? undefined : projectCfg.layout;
    const topCodeEntries = await codeDirectories(root);
    const featureDomains = domainsOf(layout, topCodeEntries);
    const allowedDomains = new Set(['shared', ...featureDomains]);
    const builderPath = resolve(root, 'settings/v2/packages/builder.json');
    const builder =
        layout &&
        (await readFile(builderPath, 'utf8')
            .then(JSON.parse)
            .catch((error) => {
                if (error.code !== 'ENOENT') throw error;
                return {};
            }));
    const configured = new Map(
        Object.entries({ ...layout?.features, ...layout?.resourceBundles }).map(([path, name]) => [
            resolve(root, path),
            name,
        ]),
    );
    const assetsRoot = resolve(root, 'assets');
    const directories = [];
    const scripts = await walkFiles(assetsRoot, '.ts', directories);
    for (const directory of new Set([...configured.keys(), ...directories])) {
        const path = toPosixPath(relative(root, directory));
        const file = directory + '.meta';
        let meta;
        try {
            meta = JSON.parse(await readFile(file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') {
                diagnostics.push(createDiagnostic('FORGE_BUNDLE_META_INVALID', error.message, { root, file }));
                continue;
            }
        }
        const name = configured.get(directory);
        if (!name) {
            const domain = toPosixPath(relative(codeRoot, directory));
            if (!layout && featureDomains.has(domain)) {
                if (meta && meta.userData?.isBundle !== true)
                    diagnostics.push(
                        createDiagnostic('FORGE_COARSE_BUNDLE_MISSING', 'Expected physical code bundle ' + path, {
                            root,
                            file,
                        }),
                    );
            } else if (meta?.userData?.isBundle === true) {
                diagnostics.push(
                    createDiagnostic('FORGE_MICRO_BUNDLE_FORBIDDEN', 'Unexpected Asset Bundle ' + path, {
                        root,
                        file,
                        hint: 'Only coarse feature and resource roots declared in forge.config.json may be bundles.',
                    }),
                );
            }
            continue;
        }
        if (
            meta?.userData?.isBundle !== true ||
            meta.userData.bundleName !== name ||
            !(await stat(directory).catch(() => null))?.isDirectory()
        )
            diagnostics.push(
                createDiagnostic('FORGE_COARSE_BUNDLE_MISSING', 'Expected physical bundle ' + name + ' in ' + path, {
                    root,
                    file: directory + '.meta',
                }),
            );
        else if (!Object.hasOwn(builder?.bundleConfig?.custom ?? {}, meta.userData.bundleConfigID))
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BUNDLE_PRESET_MISSING',
                    `Bundle "${name}" references unresolved Creator preset "${meta.userData.bundleConfigID ?? ''}".`,
                    {
                        root,
                        file: directory + '.meta',
                        hint: 'Save the named preset in Creator Project Settings > Bundle Config and commit settings/v2/packages/builder.json.',
                    },
                ),
            );
    }
    for (const domain of topCodeEntries) {
        if (!allowedDomains.has(domain)) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_MICRO_BUNDLE_FORBIDDEN',
                    `Fine-grained top-level directory "assets/code/${domain}" violates coarse bundle rule`,
                    {
                        root,
                        file: resolve(codeRoot, domain),
                        hint: `Place feature slices inside configured domains (${Array.from(featureDomains).join(', ')}).`,
                    },
                ),
            );
        }
    }

    const parsedTs = ts.parseJsonConfigFileContent(tsconfig, ts.sys, root);
    const canonical = ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames);
    const moduleCache = ts.createModuleResolutionCache(root, canonical, parsedTs.options);
    // TypeScript may preserve the spelling of an import on a case-insensitive filesystem.
    // Use the same on-disk path for domain checks, transitive walks and cycle detection.
    const paths = new Map(scripts.map((file) => [canonical(toPosixPath(file)), toPosixPath(file)]));
    const resolveTarget = (containingFile, spec) => {
        const res = ts.resolveModuleName(spec, containingFile, parsedTs.options, ts.sys, moduleCache);
        if (!res.resolvedModule) return null;
        const path = toPosixPath(resolve(res.resolvedModule.resolvedFileName));
        return paths.get(canonical(path)) ?? path;
    };

    const forgeDir = toPosixPath(resolve(root, 'assets/forge')) + '/';
    const forgeCoreDir = forgeDir + 'core/';
    const forgeRuntimeDir = forgeDir + 'runtime/';
    const kitsDir = forgeDir + 'kits/';
    const forgeContractsFile = forgeDir + 'contracts.ts';
    const sharedCodeDir = toPosixPath(resolve(root, 'assets/code/shared')) + '/';
    const bootRoot = resolve(root, layout?.boot ?? 'assets/boot');
    const bootCodeDir = toPosixPath(bootRoot) + '/';

    // Resolve each edge once, then reuse it for direct boundaries, cycles and transitive purity.
    const importsByFile = new Map();
    const codeDomainPrefix = toPosixPath(codeRoot) + '/';
    for (const file of scripts) {
        const norm = toPosixPath(file);
        const text = await workspace.text(file);
        const edges = workspace.imports(file, text).map((edge) => {
            const target = resolveTarget(file, edge.spec);
            // Prefer resolved paths: an alias may point outside its apparent feature.
            const targetDomain = target?.startsWith(codeDomainPrefix)
                ? target.slice(codeDomainPrefix.length).split('/')[0]
                : edge.spec.startsWith('@code/')
                  ? edge.spec.split('/')[1]
                  : undefined;
            return { ...edge, target, targetDomain };
        });
        importsByFile.set(norm, edges);
    }
    const featurePath = indexFeaturePaths(importsByFile, featureDomains);
    for (const [file, edges] of importsByFile) {
        const isCoreOrContract = file.startsWith(forgeCoreDir) || file === forgeContractsFile;
        const isKit = file.startsWith(kitsDir);
        if (isCoreOrContract || isKit) {
            for (const edge of edges) {
                const { target } = edge;
                const forbidden =
                    edge.spec === 'cc' ||
                    edge.spec.startsWith('cc/') ||
                    edge.spec.startsWith('@code/') ||
                    (isKit && target === null) ||
                    (target !== null &&
                        !target.startsWith(forgeCoreDir) &&
                        target !== forgeContractsFile &&
                        !(isKit && target.startsWith(kitsDir)));
                if (forbidden) {
                    diagnostics.push(
                        createDiagnostic(
                            isKit ? 'FORGE_KIT_IMPURE' : 'FORGE_CORE_IMPURE',
                            `Engine-independent source cannot import engine or upper layer "${edge.spec}"`,
                            {
                                root,
                                file,
                                line: edge.line,
                                column: edge.column,
                                hint: 'Keep core, contracts and simulation kits engine-independent.',
                            },
                        ),
                    );
                }
            }
            continue;
        }

        if (file.startsWith(forgeDir)) {
            for (const edge of edges) {
                const { target } = edge;
                if (
                    edge.spec.startsWith('@code/') ||
                    (target?.startsWith(toPosixPath(resolve(root, 'assets')) + '/') && !target.startsWith(forgeDir))
                ) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_RUNTIME_IMPORTS_BUSINESS',
                            `Runtime imports business module "${edge.spec}".`,
                            { root, file, line: edge.line, column: edge.column },
                        ),
                    );
                }
            }
            continue;
        }
        const ownerDomain = file.startsWith(codeDomainPrefix)
            ? file.slice(codeDomainPrefix.length).split('/')[0]
            : undefined;
        for (const edge of edges) {
            const { targetDomain } = edge;
            if (featureDomains.has(ownerDomain)) {
                if (targetDomain && featureDomains.has(targetDomain) && targetDomain !== ownerDomain) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_CROSS_BUNDLE_IMPORT',
                            `Feature bundle "${ownerDomain}" directly imports sibling feature bundle "${targetDomain}" ("${edge.spec}")`,
                            {
                                root,
                                file,
                                line: edge.line,
                                column: edge.column,
                                hint: 'Cross-bundle calls must communicate exclusively via @code/shared/contracts/* keys and types.',
                            },
                        ),
                    );
                }
            }
            if (edge.typeOnly) continue;
            if (file.startsWith(sharedCodeDir)) {
                const path = featurePath(edge);
                const engine =
                    file.startsWith(sharedCodeDir + 'contracts/') &&
                    (edge.spec === 'cc' || edge.spec.startsWith('cc/'));
                if (engine || path) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_CONTRACT_VALUE_IMPORT',
                            `Shared contract "${toPosixPath(relative(root, file))}" value-imports "${path ?? edge.spec}" into main chunks`,
                            {
                                root,
                                file,
                                line: edge.line,
                                column: edge.column,
                                hint: 'Export only ViewKey/AssetKey constants and `import type` declarations from shared contracts.',
                            },
                        ),
                    );
                }
            } else if (file.startsWith(bootCodeDir)) {
                const path = featurePath(edge);
                if (!path) continue;
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BOOT_IMPORTS_FEATURE_BUNDLE',
                        `Boot script "${toPosixPath(relative(root, file))}" imports feature bundle "${path}", pulling subpackage code into main bundle`,
                        {
                            root,
                            file,
                            line: edge.line,
                            column: edge.column,
                            hint: 'Import only @code/shared/contracts/* in boot/ and load feature bundles lazily via UIManager.registerBundleLoader.',
                        },
                    ),
                );
            }
        }
    }

    const allowedRoots = new Set(['boot', 'forge', 'code', 'res']);
    const retiredRoots = layout
        ? (await readdir(resolve(root, 'assets'), { withFileTypes: true }))
              .filter((entry) =>
                  entry.isDirectory()
                      ? !allowedRoots.has(entry.name)
                      : !(entry.name.endsWith('.meta') && allowedRoots.has(entry.name.slice(0, -5))),
              )
              .map((entry) => 'assets/' + entry.name)
        : ['assets/framework'];
    for (const directory of retiredRoots) {
        const path = resolve(root, directory);
        if (await stat(path).catch(() => null))
            diagnostics.push(
                createDiagnostic(
                    directory === 'assets/framework'
                        ? 'FORGE_LEGACY_FRAMEWORK_PRESENT'
                        : 'FORGE_NONSTANDARD_ASSET_ROOT',
                    'Unexpected top-level asset: ' + directory,
                    { root, file: path },
                ),
            );
    }

    diagnostics.push(...auditEagerImports(root, importsByFile));

    for (const file of importsByFile.keys()) {
        if (!file.startsWith(codeDomainPrefix) || !/(?:ViewModel|Store|Session)\.ts$/.test(file)) continue;
        const visited = new Set();
        function visit(current, chain) {
            if (visited.has(current)) return;
            visited.add(current);
            for (const edge of importsByFile.get(current) ?? []) {
                const { target } = edge;
                if (
                    edge.spec === 'cc' ||
                    edge.spec.startsWith('cc/') ||
                    edge.spec === '@forge/runtime' ||
                    edge.spec.startsWith('@forge/runtime/') ||
                    target?.startsWith(forgeRuntimeDir)
                ) {
                    diagnostics.push(
                        createDiagnostic(
                            file.endsWith('ViewModel.ts')
                                ? 'FORGE_VIEWMODEL_UI_DEPENDENCY'
                                : 'FORGE_DOMAIN_UI_DEPENDENCY',
                            `Pure business dependency reaches the UI runtime: ${[...chain, edge.spec].join(' -> ')}`,
                            { root, file: current, line: edge.line, column: edge.column },
                        ),
                    );
                } else if (target && importsByFile.has(target)) {
                    visit(target, [...chain, edge.spec]);
                }
            }
        }
        visit(file, [toPosixPath(relative(root, file))]);
    }

    // 6. Cocos Creator 3.8 ESM import-map `.ts` extension & 1-Component-per-file checks
    for (const file of scripts) {
        const text = await workspace.text(file);
        const sf = workspace.tree(file, text);
        const decorators = ccclassDecorators(sf);
        if (decorators.length > 1) {
            const pos = sf.getLineAndCharacterOfPosition(decorators[1].getStart(sf));
            diagnostics.push(
                createDiagnostic(
                    'FORGE_MULTIPLE_CCCLASS_IN_FILE',
                    `Expected at most one @ccclass decorator per script (found ${decorators.length})`,
                    {
                        root,
                        file,
                        line: pos.line + 1,
                        column: pos.character + 1,
                        hint:
                            decorators[0].parent === decorators[1].parent
                                ? 'Remove the duplicate @ccclass decorator from this class.'
                                : 'Split each @ccclass Component subclass into its own .ts script file.',
                    },
                ),
            );
        }

        for (const edge of importsByFile.get(toPosixPath(file))) {
            const relative = /^\.{1,2}\//.test(edge.spec);
            if (edge.typeOnly || (!relative && !edge.spec.startsWith('@'))) continue;
            const mapped = relative ? edge.spec : (importMap[edge.spec] ?? edge.spec);
            if (typeof mapped === 'string' && mapped.endsWith('.ts')) continue;
            diagnostics.push(
                createDiagnostic(
                    relative ? 'FORGE_RELATIVE_EXTENSION_REQUIRED' : 'FORGE_IMPORT_MAP_EXTENSION_REQUIRED',
                    `Import "${edge.spec}" must resolve to an explicit .ts target for Cocos 3.8 SystemJS`,
                    {
                        root,
                        file,
                        line: edge.line,
                        column: edge.column,
                        hint: relative
                            ? 'Use the explicit .ts file path for this value import or re-export.'
                            : `Add "${edge.spec}" -> "./assets/...ts" to both import-map.json and tsconfig.json.`,
                    },
                ),
            );
        }
    }

    // Inspect live Cocos Creator 3.8 packer-driver resolution maps when present on disk
    for (const targetName of ['editor', 'preview']) {
        const resMapPath = resolve(
            root,
            `temp/programming/packer-driver/targets/${targetName}/resolution-detail-map.json`,
        );
        try {
            const rawMap = JSON.parse(await readFile(resMapPath, 'utf8'));
            for (const [fileUrl, specRecords] of Object.entries(rawMap ?? {})) {
                if (!specRecords || typeof specRecords !== 'object') continue;
                for (const [spec, detail] of Object.entries(specRecords)) {
                    if (
                        detail &&
                        typeof detail === 'object' &&
                        (detail.type === 'error' || (typeof detail.error === 'string' && detail.error.trim()))
                    ) {
                        diagnostics.push(
                            createDiagnostic(
                                'FORGE_CREATOR_RESOLUTION_ERROR',
                                `Creator ${targetName} packer-driver failed resolving "${spec}" from "${fileUrl}": ${detail.error ?? 'unresolved'}`,
                                {
                                    root,
                                    file: resMapPath,
                                    hint: 'Ensure import-map.json is applied in Creator Editor.Profile and every alias points to an explicit .ts file.',
                                },
                            ),
                        );
                    }
                }
            }
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
    }

    // Source footprint and physical build budgets
    const sourceFootprint = {
        forgeCoreBytes: await computeDirectoryBytes(resolve(root, 'assets/forge/core')),
        forgeRuntimeBytes: await computeDirectoryBytes(resolve(root, 'assets/forge/runtime')),
        codeBundlesBytes: {},
        bootBytes: await computeDirectoryBytes(bootRoot),
    };
    for (const domain of topCodeEntries)
        sourceFootprint.codeBundlesBytes[domain] = await computeDirectoryBytes(resolve(codeRoot, domain));
    let buildReport = null;
    if (options.buildDir) {
        buildReport = await auditBuildOutput(resolve(root, options.buildDir), {
            root,
            channel,
            budgetOverrides,
        });
        diagnostics.push(...buildReport.diagnostics);
    }

    return {
        ok: !diagnostics.some((d) => d.severity === 'error'),
        channel,
        sourceFootprint,
        buildReport,
        diagnostics,
    };
}
