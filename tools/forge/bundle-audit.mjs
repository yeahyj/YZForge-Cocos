import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { auditEagerImports } from './module-cycles.mjs';
import { FEATURE_BUNDLE_DOMAINS, walkFiles, computeDirectoryBytes, readForgeProjectConfig } from './project-files.mjs';
import { createSourceWorkspace, readProjectAliases } from './module-resolution.mjs';
import { auditBuildOutput } from './build-output-audit.mjs';
export { readForgeProjectConfig } from './project-files.mjs';
export { CHANNEL_BUDGET_PROFILES, auditBuildOutput } from './build-output-audit.mjs';

/**
 * Checks core purity, business bundle boundaries, import maps and delivery budgets.
 */
export async function auditForgeProject(root = process.cwd(), options = {}) {
    const workspace = options.workspace ?? createSourceWorkspace();
    const diagnostics = [];
    const projectCfg = await readForgeProjectConfig(root);
    const channel = options.channel ?? projectCfg.channel ?? 'wechat';
    const budgetOverrides = { ...projectCfg.budgetOverrides, ...options.budgetOverrides };

    const { tsconfigPath, importMap } = await readProjectAliases(root, diagnostics);
    // 2. Coarse-grained code bundle physical check under assets/code/
    const codeRoot = resolve(root, 'assets/code');
    const layout = projectCfg.layout;
    const featureDomains = layout?.features
        ? new Set(Object.keys(layout.features).map((path) => toPosixPath(relative(codeRoot, resolve(root, path)))))
        : FEATURE_BUNDLE_DOMAINS;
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
    for (const [path, name] of Object.entries({ ...layout?.features, ...layout?.resourceBundles })) {
        const directory = resolve(root, path);
        const meta = await readFile(directory + '.meta', 'utf8')
            .then(JSON.parse)
            .catch((error) => {
                if (error.code !== 'ENOENT') throw error;
            });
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
    let topCodeEntries = [];
    try {
        topCodeEntries = await readdir(codeRoot, { withFileTypes: true });
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    for (const entry of topCodeEntries) {
        if (!entry.isDirectory()) continue;
        if (!allowedDomains.has(entry.name)) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_MICRO_BUNDLE_FORBIDDEN',
                    `Fine-grained top-level directory "assets/code/${entry.name}" violates coarse bundle rule`,
                    {
                        root,
                        file: resolve(codeRoot, entry.name),
                        hint: `Place feature slices inside coarse domains (${Array.from(allowedDomains).join(', ')}), e.g. assets/code/lobby/${entry.name}/`,
                    },
                ),
            );
        }
    }

    for (const metaPath of await walkFiles(codeRoot, '.meta')) {
        const relMeta = toPosixPath(relative(codeRoot, metaPath));
        const segments = relMeta.split('/');
        const depth = segments.length;
        const metaJson = JSON.parse(await readFile(metaPath, 'utf8'));
        if (depth === 1 && metaJson?.importer === 'directory') {
            const domainName = relMeta.slice(0, -'.meta'.length);
            if (featureDomains.has(domainName) && metaJson?.userData?.isBundle !== true) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_COARSE_BUNDLE_MISSING',
                        `Coarse feature domain "assets/code/${domainName}" must be configured as a physical Cocos Code Bundle (isBundle: true)`,
                        {
                            root,
                            file: metaPath,
                            hint: `Configure assets/code/${domainName} as a Cocos Asset Bundle (e.g. bundleName: "forge-${domainName}-code", bundleConfigID: "forge-code").`,
                        },
                    ),
                );
            }
        } else if (depth >= 2 && metaJson?.userData?.isBundle === true) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_MICRO_BUNDLE_FORBIDDEN',
                    `Vertical slice "${relMeta.slice(0, -5)}" must NOT be configured as an independent Cocos Asset Bundle`,
                    {
                        root,
                        file: metaPath,
                        hint: 'Only coarse domain roots (e.g. code/lobby, code/battle) may be code bundles; slices stay plain folders.',
                    },
                ),
            );
        }
    }

    const parsedTs = ts.parseJsonConfigFileContent(
        ts.readConfigFile(tsconfigPath, ts.sys.readFile).config ?? {},
        ts.sys,
        root,
    );
    const moduleCache = ts.createModuleResolutionCache(root, (name) => name, parsedTs.options);
    const resolveTarget = (containingFile, spec) => {
        const res = ts.resolveModuleName(spec, containingFile, parsedTs.options, ts.sys, moduleCache);
        return res.resolvedModule?.resolvedFileName ? toPosixPath(resolve(res.resolvedModule.resolvedFileName)) : null;
    };

    const forgeDir = toPosixPath(resolve(root, 'assets/forge')) + '/';
    const forgeCoreDir = forgeDir + 'core/';
    const forgeRuntimeDir = forgeDir + 'runtime/';
    const kitsDir = forgeDir + 'kits/';
    const forgeContractsFile = forgeDir + 'contracts.ts';
    const forgeIndexFile = forgeDir + 'index.ts';
    const sharedCodeDir = toPosixPath(resolve(root, 'assets/code/shared')) + '/';
    const bootRoot = resolve(root, layout?.boot ?? 'assets/boot');
    const bootCodeDir = toPosixPath(bootRoot) + '/';

    const importsByFile = new Map();
    // Core and contracts are engine-free. The runtime must never depend on business code.
    for (const file of await walkFiles(resolve(root, 'assets/forge'), '.ts')) {
        const norm = toPosixPath(file);
        const text = await workspace.text(file);
        const edges = workspace.imports(file, text);
        importsByFile.set(norm, edges);

        const isCoreOrContract = norm.startsWith(forgeCoreDir) || norm === forgeContractsFile;
        const isKit = norm.startsWith(kitsDir);
        if (isCoreOrContract || isKit) {
            for (const edge of edges) {
                const target = resolveTarget(file, edge.spec);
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

        if (norm.startsWith(forgeRuntimeDir) || norm === forgeIndexFile) {
            for (const edge of edges) {
                const target = resolveTarget(file, edge.spec);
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
        }
    }

    const codeDomainPrefix = toPosixPath(codeRoot) + '/';
    const businessFiles = [...(await walkFiles(codeRoot, '.ts')), ...(await walkFiles(bootRoot, '.ts'))];
    for (const file of businessFiles) {
        const norm = toPosixPath(file);
        const relFromCode = norm.slice(codeDomainPrefix.length);
        const ownerDomain = norm.startsWith(codeDomainPrefix) ? relFromCode.split('/')[0] : undefined;
        const text = await workspace.text(file);
        const edges = workspace.imports(file, text);
        importsByFile.set(norm, edges);

        for (const edge of edges) {
            const target = resolveTarget(file, edge.spec);

            // 4b. Cross-Bundle Reference Isolation (`lobby` <-> `battle`)
            if (featureDomains.has(ownerDomain)) {
                let targetDomain = null;
                if (edge.spec.startsWith('@code/')) {
                    targetDomain = edge.spec.slice('@code/'.length).split('/')[0];
                } else if (target !== null && target.startsWith(codeDomainPrefix)) {
                    targetDomain = target.slice(codeDomainPrefix.length).split('/')[0];
                }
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
        }

        if (norm.startsWith(sharedCodeDir)) {
            for (const edge of edges) {
                if (edge.typeOnly) continue;
                const target = resolveTarget(file, edge.spec);
                const pullsFeatureImpl =
                    (norm.startsWith(sharedCodeDir + 'contracts/') &&
                        (edge.spec === 'cc' || edge.spec.startsWith('cc/'))) ||
                    (target !== null && target.includes('/assets/code/') && !target.startsWith(sharedCodeDir));
                if (pullsFeatureImpl) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_CONTRACT_VALUE_IMPORT',
                            `Shared contract "${toPosixPath(relative(root, file))}" value-imports "${edge.spec}", which would pull feature code into main chunks`,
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
            }
        }

        if (norm.startsWith(bootCodeDir)) {
            for (const edge of edges) {
                if (edge.typeOnly) continue;
                const target = resolveTarget(file, edge.spec);
                const pullsFeatureBundle =
                    (edge.spec.startsWith('@code/') && featureDomains.has(edge.spec.split('/')[1])) ||
                    (target !== null &&
                        target.includes('/assets/code/') &&
                        !target.startsWith(sharedCodeDir) &&
                        !target.startsWith(bootCodeDir));
                if (pullsFeatureBundle) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_BOOT_IMPORTS_FEATURE_BUNDLE',
                            `Boot script "${toPosixPath(relative(root, file))}" imports feature bundle "${edge.spec}", pulling subpackage code into main bundle`,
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

    diagnostics.push(...auditEagerImports(root, importsByFile, resolveTarget));

    for (const file of importsByFile.keys()) {
        if (!file.startsWith(codeDomainPrefix) || !/(?:ViewModel|Store|Session)\.ts$/.test(file)) continue;
        const visited = new Set();
        function visit(current, chain) {
            if (visited.has(current)) return;
            visited.add(current);
            for (const edge of importsByFile.get(current) ?? []) {
                const target = resolveTarget(current, edge.spec);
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
    const forgeAndCodeFiles = [...(await walkFiles(resolve(root, 'assets/forge'), '.ts')), ...businessFiles];
    for (const file of forgeAndCodeFiles) {
        const text = await workspace.text(file);
        const sf = workspace.tree(file, text);
        let ccclassCount = 0;
        const countDecorators = (node) => {
            if (ts.isDecorator(node)) {
                const expr = node.expression;
                if (
                    (ts.isCallExpression(expr) &&
                        ts.isIdentifier(expr.expression) &&
                        expr.expression.text === 'ccclass') ||
                    (ts.isIdentifier(expr) && expr.text === 'ccclass')
                ) {
                    ccclassCount++;
                }
            }
            ts.forEachChild(node, countDecorators);
        };
        countDecorators(sf);
        if (ccclassCount > 1) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_MULTIPLE_CCCLASS_IN_FILE',
                    `Cocos Creator 3.8 allows at most one @ccclass Component per script (found ${ccclassCount})`,
                    {
                        root,
                        file,
                        hint: 'Split each @ccclass Component subclass into its own .ts script file.',
                    },
                ),
            );
        }

        for (const edge of workspace.imports(file, text)) {
            if (!edge.spec.startsWith('@')) continue;
            const exactMapped = importMap[edge.spec];
            if (typeof exactMapped === 'string') {
                if (!/\.(?:[cm]?js|tsx?)$/i.test(exactMapped)) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_IMPORT_MAP_EXTENSION_REQUIRED',
                            `import-map.json target "${exactMapped}" for "${edge.spec}" must end with an explicit .ts/.js extension for Cocos 3.8 SystemJS`,
                            { root, file, line: edge.line, column: edge.column },
                        ),
                    );
                }
                continue;
            }
            if (!edge.typeOnly && !/\.(?:[cm]?js|tsx?)$/i.test(edge.spec)) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_IMPORT_MAP_EXTENSION_REQUIRED',
                        `Alias sub-path "${edge.spec}" uses directory mapping without a .ts extension; register an exact .ts entry in import-map.json for Cocos 3.8 ESM`,
                        {
                            root,
                            file,
                            line: edge.line,
                            column: edge.column,
                            hint: `Add "${edge.spec}" -> "./assets/...ts" to both import-map.json and tsconfig.json.`,
                        },
                    ),
                );
            }
        }
    }

    // 6. Inspect live Cocos Creator 3.8 packer-driver resolution maps when present on disk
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
    for (const entry of topCodeEntries) {
        if (entry.isDirectory()) {
            sourceFootprint.codeBundlesBytes[entry.name] = await computeDirectoryBytes(resolve(codeRoot, entry.name));
        }
    }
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
