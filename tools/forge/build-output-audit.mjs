import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative, basename } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { decodeUuid } from './asset-metadata.mjs';
import { auditResourceFiles } from './bundle-resources.mjs';
import { featureDomains, codeDirectories, layoutIssue, walkFiles, readForgeProjectConfig } from './project-files.mjs';

const BUNDLE_CONFIG_NAME = /^config(?:\.[\w-]+)?\.json$/;

// Creator 可省略空资源包。只有确认源目录为空时才放行，缺少源目录的独立产物验收仍按全量清单执行。
async function hasResources(directory) {
    let entries;
    try {
        entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') return true;
        throw error;
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (await hasResources(resolve(directory, entry.name))) return true;
        } else if (!entry.name.endsWith('.meta') && entry.name !== '.gitkeep') return true;
    }
    return false;
}

export const CHANNEL_BUDGET_PROFILES = Object.freeze({
    wechat: Object.freeze({
        channel: 'wechat',
        mainMaxBytes: 4 * 1024 * 1024,
        subpackageMaxBytes: 4 * 1024 * 1024,
        sharedChunksMaxBytes: Math.floor(1.5 * 1024 * 1024),
        totalMaxBytes: 20 * 1024 * 1024,
    }),
    douyin: Object.freeze({
        channel: 'douyin',
        mainMaxBytes: 4 * 1024 * 1024,
        subpackageMaxBytes: 4 * 1024 * 1024,
        sharedChunksMaxBytes: Math.floor(1.5 * 1024 * 1024),
        totalMaxBytes: 20 * 1024 * 1024,
    }),
    'douyin-iap': Object.freeze({
        channel: 'douyin-iap',
        mainMaxBytes: 4 * 1024 * 1024,
        subpackageMaxBytes: 8 * 1024 * 1024,
        sharedChunksMaxBytes: 2 * 1024 * 1024,
        totalMaxBytes: 30 * 1024 * 1024,
    }),
    'android-apk': Object.freeze({
        channel: 'android-apk',
        mainMaxBytes: 15 * 1024 * 1024,
        subpackageMaxBytes: 50 * 1024 * 1024,
        sharedChunksMaxBytes: 5 * 1024 * 1024,
        totalMaxBytes: 150 * 1024 * 1024,
    }),
    'ios-app': Object.freeze({
        channel: 'ios-app',
        mainMaxBytes: 15 * 1024 * 1024,
        subpackageMaxBytes: 50 * 1024 * 1024,
        sharedChunksMaxBytes: 5 * 1024 * 1024,
        totalMaxBytes: 150 * 1024 * 1024,
    }),
});

/**
 * Audits physical build output directory (e.g. WeChat/Douyin `game.json` + `subpackages` + `src/chunks`)
 * against channel size budgets and physical business-code boundaries.
 */
export async function auditBuildOutput(buildDir, options = {}) {
    const { root = process.cwd(), channel = 'wechat', budgetOverrides = {} } = options;
    const diagnostics = [];
    const baseBudget = CHANNEL_BUDGET_PROFILES[channel];
    const budget = {
        ...baseBudget,
        ...budgetOverrides,
    };

    const invalid = (message) => ({
        ok: false,
        channel,
        budget,
        diagnostics: [
            createDiagnostic('FORGE_BUILD_DIR_INVALID', message, {
                root,
                file: typeof buildDir === 'string' ? buildDir : undefined,
            }),
        ],
    });
    if (!Object.hasOwn(CHANNEL_BUDGET_PROFILES, channel)) {
        return invalid('Unknown release channel: ' + channel);
    }
    if (Object.keys(budgetOverrides).some((key) => !Object.hasOwn(baseBudget, key) || key === 'channel'))
        return invalid('Unknown build budget override.');
    if (Object.values(budgetOverrides).some((limit) => !Number.isSafeInteger(limit) || limit < 0))
        return invalid('Build budgets must be nonnegative byte counts.');
    if (typeof buildDir !== 'string' || !buildDir.trim()) return invalid('Expected a build directory path.');
    const { layout } = await readForgeProjectConfig(root);
    const issue = layoutIssue(layout);
    if (issue) return invalid(issue);
    const bundles = Object.entries(layout?.resourceBundles ?? {});
    if (channel === 'android-apk' || channel === 'ios-app') {
        const { auditNativePackage } = await import('./native-package-audit.mjs');
        const resourceBundles = {};
        for (const [directory, name] of bundles) {
            if (await hasResources(resolve(root, directory))) resourceBundles[directory] = name;
        }
        return auditNativePackage(buildDir, {
            channel,
            budget,
            layout: { ...layout, resourceBundles },
            root,
        });
    }
    const entry = await stat(resolve(buildDir, 'game.js')).catch(() => null);
    if (!entry?.isFile() || !entry.size) return invalid('Missing mini game entry game.js.');
    let subpackageRoots;
    const bundleNames = new Map();
    const gameJsonPath = resolve(buildDir, 'game.json');
    try {
        const gameJson = JSON.parse(await readFile(gameJsonPath, 'utf8'));
        if (!gameJson || typeof gameJson !== 'object' || Array.isArray(gameJson))
            return invalid('Invalid game.json manifest.');
        const declared = gameJson.subpackages ?? gameJson.subPackages ?? [];
        if (!Array.isArray(declared) || declared.some((sp) => !sp || typeof sp.root !== 'string' || !sp.root))
            return invalid('Invalid subpackage declarations.');
        subpackageRoots = declared.map((sp) => sp.root.replace(/\/+$/, ''));
        for (const [i, path] of subpackageRoots.entries()) {
            if (!path || path.split('/').some((part) => !part || part === '.' || part === '..') || /[:\\]/.test(path))
                return invalid('Invalid subpackage root: ' + path);
            if (subpackageRoots.some((other, j) => i !== j && (other === path || path.startsWith(other + '/'))))
                return invalid('Overlapping subpackage roots: ' + path);
            const name = declared[i].name ?? path.split('/').at(-1);
            if (typeof name !== 'string' || !name) return invalid('Invalid subpackage name: ' + path);
            if ([...bundleNames.values()].includes(name)) return invalid('Duplicate subpackage name: ' + name);
            bundleNames.set(path, name);
        }
    } catch (err) {
        if (err instanceof SyntaxError) return invalid('Cannot parse game.json.');
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR')
            return invalid('Expected the mini game release manifest game.json.');
        throw err;
    }

    const resources = [];
    for (const [directory, name] of bundles) {
        const path = subpackageRoots.find((entry) => bundleNames.get(entry) === name);
        const files = path ? await readdir(resolve(buildDir, path)).catch(() => []) : [];
        const configs = files.filter((file) => BUNDLE_CONFIG_NAME.test(file));
        if (configs.length > 1) return invalid('Multiple bundle configs for ' + name);
        const config = configs[0];
        const resource =
            config &&
            (await readFile(resolve(buildDir, path, config), 'utf8')
                .then(JSON.parse)
                .catch(() => null));
        // 只有缺包或正确命名的空清单可以按空目录放行。正常包由 auditResourceFiles 遍历一次。
        const canOmit = !path || (resource?.name === name && !resource.uuids?.length);
        if (canOmit && !(await hasResources(resolve(root, directory)))) continue;
        if (resource?.name !== name) {
            diagnostics.push(
                createDiagnostic('FORGE_BUILD_RESOURCE_MISSING', 'Missing packaged resource bundle ' + name, {
                    root,
                    file: gameJsonPath,
                }),
            );
        } else {
            resources.push({ directory, path, config, resource });
        }
    }

    // 同一份文件清单用于主包、分包、引擎、共享块、远程包和脚本归属，避免反复遍历产物。
    const files = await walkFiles(buildDir);
    const nonempty = new Set();
    const subBytes = new Map(subpackageRoots.map((path) => [path, 0]));
    const ownerOf = (path) => subpackageRoots.find((name) => path.startsWith(name + '/'));
    let mainBytes = 0,
        remoteBytes = 0,
        sharedChunksBytes = 0,
        engineBytes = 0;
    for (let start = 0; start < files.length; start += 32) {
        const batch = files.slice(start, start + 32).filter((file) => !file.endsWith('.meta'));
        const stats = await Promise.all(batch.map((file) => stat(file)));
        for (const [i, file] of batch.entries()) {
            const path = toPosixPath(relative(buildDir, file));
            const bytes = stats[i].size;
            if (bytes) nonempty.add(path);
            const sub = ownerOf(path);
            if (sub) subBytes.set(sub, subBytes.get(sub) + bytes);
            else if (path.startsWith('remote/')) remoteBytes += bytes;
            else mainBytes += bytes;
            if (path.startsWith('src/chunks/')) sharedChunksBytes += bytes;
            if (path.startsWith('cocos-js/')) engineBytes += bytes;
        }
    }
    for (const bundle of resources) {
        diagnostics.push(...(await auditResourceFiles(bundle, nonempty, root, buildDir)));
    }
    const subpackageMetrics = [];
    let subpackagesTotalBytes = 0;

    for (const relRoot of subpackageRoots) {
        const absSub = resolve(buildDir, relRoot);
        if (!toPosixPath(absSub).startsWith(toPosixPath(resolve(buildDir)) + '/'))
            return invalid('Invalid subpackage root: ' + relRoot);
        const bytes = subBytes.get(relRoot);
        if (!bytes) return invalid('Missing or empty subpackage: ' + relRoot);
        subpackagesTotalBytes += bytes;
        subpackageMetrics.push({ root: relRoot, bytes });
        if (bytes > budget.subpackageMaxBytes) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BUNDLE_BUDGET_SUBPACKAGE_EXCEEDED',
                    `Subpackage "${relRoot}" (${bytes} bytes) exceeds ${channel} subpackage limit (${budget.subpackageMaxBytes} bytes)`,
                    { root, file: absSub },
                ),
            );
        }
    }

    const totalBytes = mainBytes + subpackagesTotalBytes;

    if (mainBytes > budget.mainMaxBytes) {
        diagnostics.push(
            createDiagnostic(
                'FORGE_BUNDLE_BUDGET_MAIN_EXCEEDED',
                `Main package (${mainBytes} bytes) exceeds ${channel} main limit (${budget.mainMaxBytes} bytes)`,
                { root, file: buildDir },
            ),
        );
    }
    if (sharedChunksBytes > budget.sharedChunksMaxBytes) {
        diagnostics.push(
            createDiagnostic(
                'FORGE_BUNDLE_BUDGET_CHUNKS_EXCEEDED',
                `Shared runtime chunks (${sharedChunksBytes} bytes) exceed ${channel} shared chunk budget (${budget.sharedChunksMaxBytes} bytes)`,
                { root, file: buildDir },
            ),
        );
    }
    if (totalBytes > budget.totalMaxBytes) {
        diagnostics.push(
            createDiagnostic(
                'FORGE_BUNDLE_BUDGET_TOTAL_EXCEEDED',
                `Total build size (${totalBytes} bytes) exceeds ${channel} total limit (${budget.totalMaxBytes} bytes)`,
                { root, file: buildDir },
            ),
        );
    }

    // Creator registers every script under its stable AssetDB UUID, including minified scripts.
    const featureScripts = new Map();
    const featureCounts = new Map();
    const features = layout?.features ?? {};
    const folders = layout?.features
        ? Object.keys(features).map((path) => resolve(root, path))
        : Array.from(featureDomains(layout, await codeDirectories(root)), (domain) =>
              resolve(root, 'assets/code', domain),
          );
    const excluded = new Set(layout?.excludedUuids ?? []);
    for (const folder of folders) {
        const metas = await walkFiles(folder, '.ts.meta');
        if (!metas.length) continue;
        let bundle;
        try {
            bundle = JSON.parse(await readFile(folder + '.meta', 'utf8')).userData?.bundleName;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        for (const meta of metas) {
            const { uuid } = JSON.parse(await readFile(meta, 'utf8'));
            if (uuid) featureScripts.set(uuid, { bundle, source: toPosixPath(relative(root, meta)).slice(0, -5) });
        }
    }
    for (const file of files) {
        if (!file.endsWith('.js')) continue;
        const relFile = toPosixPath(relative(buildDir, file));
        const sub = ownerOf(relFile);
        const content = await readFile(file, 'utf8');
        for (const match of content.matchAll(/\b_RF\.push\(\s*\{\s*\}\s*,\s*["']([^"']+)["']/g)) {
            const uuid = decodeUuid(match[1]);
            if (excluded.has(uuid))
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_EXCLUDED_ASSET_EMITTED',
                        'Excluded sample script ' + uuid + ' was emitted in ' + relFile,
                        { root, file },
                    ),
                );
            const feature = featureScripts.get(uuid);
            if (!feature) continue;
            if (sub && (!feature.bundle || bundleNames.get(sub) === feature.bundle)) {
                const found = featureCounts.get(sub) ?? new Set();
                found.add(uuid);
                featureCounts.set(sub, found);
            } else {
                const main = !sub && !relFile.startsWith('remote/');
                diagnostics.push(
                    createDiagnostic(
                        main ? 'FORGE_MAIN_CONTAINS_FEATURE' : 'FORGE_FEATURE_BUNDLE_MISMATCH',
                        `Feature script "${feature.source}" was emitted in ${sub ?? relFile}, expected ${feature.bundle ?? 'a local subpackage'}.`,
                        { root, file },
                    ),
                );
            }
        }
    }
    if (excluded.size) {
        for (const file of files) {
            if (!BUNDLE_CONFIG_NAME.test(basename(file))) continue;
            const manifest = await readFile(file, 'utf8')
                .then(JSON.parse)
                .catch(() => null);
            if (!manifest || !Array.isArray(manifest.uuids ?? [])) return invalid('Invalid bundle config: ' + file);
            for (const id of manifest.uuids ?? []) {
                const uuid = typeof id === 'string' ? decodeUuid(id.split('@')[0]) : undefined;
                if (excluded.has(uuid))
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_EXCLUDED_ASSET_EMITTED',
                            'Excluded asset ' + uuid + ' was emitted in ' + manifest.name,
                            { root, file },
                        ),
                    );
            }
        }
    }
    for (const name of Object.values(features)) {
        if (![...featureCounts.keys()].some((sub) => bundleNames.get(sub) === name))
            diagnostics.push(
                createDiagnostic('FORGE_BUILD_FEATURE_MISSING', 'Missing generated scripts for ' + name, {
                    root,
                    file: buildDir,
                }),
            );
    }
    const settingsFiles = await readdir(resolve(buildDir, 'src')).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    const settings = settingsFiles.filter((name) => /^settings(?:\.[\w-]+)?\.json$/.test(name));
    if (settings.length > 1) return invalid('Multiple Creator startup settings files in src/.');
    const settingsPath = resolve(buildDir, 'src', settings[0] ?? 'settings.json');
    let preloadedBundles;
    if (settings.length) {
        try {
            const startup = JSON.parse(await readFile(settingsPath, 'utf8'));
            const entries = startup.assets?.preloadBundles ?? [];
            if (!Array.isArray(entries)) return invalid('Expected an array in assets.preloadBundles.');
            preloadedBundles = entries.map((entry) => (typeof entry === 'string' ? entry : entry?.bundle));
            if (preloadedBundles.some((bundle) => typeof bundle !== 'string' || !bundle))
                return invalid('Invalid entry in assets.preloadBundles.');
        } catch (error) {
            return invalid('Cannot read ' + settingsPath + ': ' + error.message);
        }
    }

    const expectedPreloads = layout?.preloadBundles;
    if (
        expectedPreloads &&
        (!preloadedBundles ||
            preloadedBundles.length !== expectedPreloads.length ||
            !expectedPreloads.every((bundle) => preloadedBundles.includes(bundle)))
    )
        diagnostics.push(
            createDiagnostic(
                'FORGE_BUILD_PRELOAD_MISMATCH',
                'Expected preload bundles ' +
                    expectedPreloads.join(', ') +
                    ', found ' +
                    (preloadedBundles?.join(', ') ?? 'no settings'),
                { root, file: settingsPath },
            ),
        );

    return {
        ok: !diagnostics.some((d) => d.severity === 'error'),
        channel,
        budget,
        mainBytes,
        remoteBytes,
        featureScripts: Object.fromEntries(Array.from(featureCounts, ([bundle, ids]) => [bundle, ids.size])),
        preloadedBundles,
        engineBytes,
        sharedChunksBytes,
        subpackagesTotalBytes,
        totalBytes,
        subpackages: subpackageMetrics,
        diagnostics,
    };
}
