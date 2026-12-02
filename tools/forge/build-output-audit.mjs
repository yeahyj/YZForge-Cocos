import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { decodeUuid } from './asset-metadata.mjs';
import { FEATURE_BUNDLE_DOMAINS, walkFiles, computeDirectoryBytes, readForgeProjectConfig } from './project-files.mjs';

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
    const baseBudget = CHANNEL_BUDGET_PROFILES[channel] ?? CHANNEL_BUDGET_PROFILES.wechat;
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
    if (typeof buildDir !== 'string' || !buildDir.trim()) return invalid('Expected a build directory path.');
    const entries = await readdir(buildDir, { withFileTypes: true }).catch((error) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
    });
    let hasPayload = false;
    for (const entry of entries) {
        const file = resolve(buildDir, entry.name);
        if (entry.isFile() && /^(?:game\.json|.+\.(?:m?js|html))$/.test(entry.name)) {
            hasPayload = (await stat(file)).size > 0;
        } else if (entry.isDirectory() && ['assets', 'src'].includes(entry.name)) {
            hasPayload = (await computeDirectoryBytes(file)) > 0;
        }
        if (hasPayload) break;
    }
    if (!hasPayload) return invalid('Expected a build directory containing a game entry or packaged assets.');
    let subpackageRoots = [];
    let hasManifest = false;
    const gameJsonPath = resolve(buildDir, 'game.json');
    try {
        const gameJson = JSON.parse(await readFile(gameJsonPath, 'utf8'));
        if (!gameJson || typeof gameJson !== 'object' || Array.isArray(gameJson))
            return invalid('Invalid game.json manifest.');
        hasManifest = true;
        const declared = gameJson.subpackages ?? gameJson.subPackages ?? [];
        if (!Array.isArray(declared) || declared.some((sp) => !sp || typeof sp.root !== 'string' || !sp.root))
            return invalid('Invalid subpackage declarations.');
        subpackageRoots = declared
            .map((sp) => (typeof sp.root === 'string' ? sp.root.replace(/^\/+|\/+$/g, '') : ''))
            .filter(Boolean);
    } catch (err) {
        if (err instanceof SyntaxError) return invalid('Cannot parse game.json.');
        if (err.code !== 'ENOENT') throw err;
    }

    // Without a channel manifest, fall back to the standard Creator subpackage layout.
    if (!hasManifest) {
        const subpackagesDir = resolve(buildDir, 'subpackages');
        const entries = await readdir(subpackagesDir, { withFileTypes: true }).catch((error) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        subpackageRoots = entries.filter((entry) => entry.isDirectory()).map((entry) => 'subpackages/' + entry.name);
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
    const { layout } = await readForgeProjectConfig(root);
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
            if (sub && (!feature.bundle || sub.split('/').at(-1) === feature.bundle)) {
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
        for (const file of await walkFiles(buildDir, 'config.json')) {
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
        if (![...featureCounts.keys()].some((sub) => sub.split('/').at(-1) === name))
            diagnostics.push(
                createDiagnostic('FORGE_BUILD_FEATURE_MISSING', 'Missing generated scripts for ' + name, {
                    root,
                    file: buildDir,
                }),
            );
    }
    const settingsPath = resolve(buildDir, 'src/settings.json');
    let preloadedBundles;
    try {
        const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
        preloadedBundles = (settings.assets?.preloadBundles ?? []).map((entry) =>
            typeof entry === 'string' ? entry : entry.bundle,
        );
        if (preloadedBundles.includes('code-battle'))
            diagnostics.push(
                createDiagnostic('FORGE_BOOT_PRELOADS_BATTLE', 'Startup preloads the battle code bundle.', {
                    root,
                    file: settingsPath,
                }),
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
