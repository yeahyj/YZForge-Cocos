import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative, basename } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { decodeUuid } from './asset-metadata.mjs';
import { FEATURE_BUNDLE_DOMAINS, walkFiles, computeDirectoryBytes, readForgeProjectConfig } from './project-files.mjs';

const BUNDLE_CONFIG_NAME = /^config(?:\.[\w-]+)?\.json$/;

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
    if (!Object.hasOwn(CHANNEL_BUDGET_PROFILES, channel)) return invalid('Unknown release channel: ' + channel);
    if (Object.values(budgetOverrides).some((limit) => !Number.isSafeInteger(limit) || limit < 0))
        return invalid('Build budgets must be nonnegative byte counts.');
    if (typeof buildDir !== 'string' || !buildDir.trim()) return invalid('Expected a build directory path.');
    const { layout } = await readForgeProjectConfig(root);
    if (channel === 'android-apk' || channel === 'ios-app') {
        const { auditNativePackage } = await import('./native-package-audit.mjs');
        return auditNativePackage(buildDir, { channel, budget, layout, root });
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

    for (const name of Object.values(layout?.resourceBundles ?? {})) {
        const path = subpackageRoots.find((entry) => bundleNames.get(entry) === name);
        const files = path ? await readdir(resolve(buildDir, path)).catch(() => []) : [];
        const config = files.find((file) => BUNDLE_CONFIG_NAME.test(file));
        const resource =
            config &&
            (await readFile(resolve(buildDir, path, config), 'utf8')
                .then(JSON.parse)
                .catch(() => null));
        if (resource?.name !== name) {
            diagnostics.push(
                createDiagnostic('FORGE_BUILD_RESOURCE_MISSING', 'Missing packaged resource bundle ' + name, {
                    root,
                    file: gameJsonPath,
                }),
            );
        }
    }

    const subpackageAbsPrefixes = subpackageRoots.map((r) => toPosixPath(resolve(buildDir, r)) + '/');
    const subpackageMetrics = [];
    let subpackagesTotalBytes = 0;

    for (const relRoot of subpackageRoots) {
        const absSub = resolve(buildDir, relRoot);
        if (!toPosixPath(absSub).startsWith(toPosixPath(resolve(buildDir)) + '/'))
            return invalid('Invalid subpackage root: ' + relRoot);
        const bytes = await computeDirectoryBytes(absSub);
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

    const remotePrefix = toPosixPath(resolve(buildDir, 'remote')) + '/';
    const remoteBytes = await computeDirectoryBytes(resolve(buildDir, 'remote'));
    const mainBytes = await computeDirectoryBytes(buildDir, (file) => {
        const norm = toPosixPath(file);
        return norm.startsWith(remotePrefix) || subpackageAbsPrefixes.some((prefix) => norm.startsWith(prefix));
    });

    const sharedChunksBytes = await computeDirectoryBytes(resolve(buildDir, 'src/chunks'));
    const engineBytes = await computeDirectoryBytes(resolve(buildDir, 'cocos-js'));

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
        : Array.from(FEATURE_BUNDLE_DOMAINS, (domain) => resolve(root, 'assets/code', domain));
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
    for (const file of await walkFiles(buildDir, '.js')) {
        const relFile = toPosixPath(relative(buildDir, file));
        const sub = subpackageRoots.find((name) => relFile.startsWith(name + '/'));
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
        for (const file of await walkFiles(buildDir, '.json')) {
            if (!BUNDLE_CONFIG_NAME.test(basename(file))) continue;
            const manifest = JSON.parse(await readFile(file, 'utf8'));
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
    const settingsPath = resolve(
        buildDir,
        'src',
        settingsFiles.find((name) => /^settings(?:\.[\w-]+)?\.json$/.test(name)) ?? 'settings.json',
    );
    let preloadedBundles;
    try {
        const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
        preloadedBundles = (settings.assets?.preloadBundles ?? []).map((entry) =>
            typeof entry === 'string' ? entry : entry.bundle,
        );
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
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
