import { open, readFile, stat } from 'node:fs/promises';
import { extname, relative } from 'node:path';
import yauzl from 'yauzl';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { walkFiles } from './project-files.mjs';

async function readPackage(file, channel) {
    const contents = new Map();
    const info = await stat(file);
    const format = extname(file).toLowerCase();
    const settingsFile =
        channel === 'ios-app'
            ? /^(?:Payload\/[^/]+\.app\/)?(?:Resources\/)?(?:data\/)?src\/settings(?:\.[\w-]+)?\.json$/
            : /^(?:base\/)?assets\/src\/settings(?:\.[\w-]+)?\.json$/;
    const topLevel = format === '.ipa' ? /^Payload\/[^/]+\.app\/([^/]+)$/ : /^([^/]+)$/;
    const isAppFile = (name) => channel === 'ios-app' && topLevel.test(name);
    const executables = new Set();
    let settings;
    let settingsPath;
    function inspect(name, bytes) {
        if (settingsFile.test(name)) {
            if (settingsPath) throw Error('Multiple packaged Creator startup settings files.');
            settingsPath = name;
            settings = JSON.parse(new TextDecoder().decode(bytes));
        } else if (
            bytes.length >= 4 &&
            [0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(
                new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0),
            )
        ) {
            executables.add(name);
        }
    }
    if (channel === 'ios-app' && format === '.app' && info.isDirectory()) {
        for (const path of await walkFiles(file)) {
            const name = toPosixPath(relative(file, path));
            contents.set(name, (await stat(path)).size);
            if (settingsFile.test(name)) inspect(name, await readFile(path));
            else if (isAppFile(name)) {
                const handle = await open(path);
                try {
                    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
                    inspect(name, buffer.subarray(0, bytesRead));
                } finally {
                    await handle.close();
                }
            }
        }
    } else {
        const extensions = channel === 'ios-app' ? ['.ipa'] : ['.apk', '.aab'];
        if (!info.isFile() || !extensions.includes(format))
            throw Error('Expected a native package: ' + (channel === 'ios-app' ? '.app or .ipa' : '.apk or .aab'));
        const archive = await yauzl.openPromise(file);
        try {
            for await (const entry of archive.eachEntry()) {
                const name = entry.fileName;
                if (name.endsWith('/')) continue;
                if (contents.has(name)) throw Error('Duplicate native package entry: ' + name);
                contents.set(name, entry.uncompressedSize);
                if (!settingsFile.test(name) && !isAppFile(name)) continue;
                const stream = await archive.openReadStreamPromise(entry);
                const chunks = [];
                let length = 0;
                for await (const chunk of stream) {
                    chunks.push(chunk);
                    length += chunk.length;
                    if (!settingsFile.test(name) && length >= 4) break;
                }
                inspect(name, Buffer.concat(chunks));
            }
        } finally {
            archive.close();
        }
    }
    const unpackedBytes = [...contents.values()].reduce((sum, bytes) => sum + bytes, 0);
    return {
        format,
        contents,
        settings,
        settingsPath,
        executables,
        unpackedBytes,
        totalBytes: info.isFile() ? info.size : unpackedBytes,
    };
}

export async function auditNativePackage(file, { channel, budget, layout, root }) {
    const diagnostics = [];
    const error = (code, message) => diagnostics.push(createDiagnostic(code, message, { root, file }));
    let pkg;
    try {
        pkg = await readPackage(file, channel);
    } catch (cause) {
        error('FORGE_NATIVE_PACKAGE_INVALID', cause.message);
        return { ok: false, channel, budget, diagnostics };
    }
    const { contents, format, settings, settingsPath, executables, totalBytes, unpackedBytes } = pkg;
    const files = [...contents.keys()].filter((name) => contents.get(name) > 0);
    const dataRoot = settingsPath?.slice(0, settingsPath.lastIndexOf('src/'));
    const architectures = new Set();
    if (channel === 'android-apk') {
        const prefix = format === '.aab' ? 'base/' : '';
        const manifest = format === '.aab' ? 'base/manifest/AndroidManifest.xml' : 'AndroidManifest.xml';
        for (const name of files) {
            if (name.startsWith(prefix)) {
                const abi = /^lib\/([^/]+)\/[^/]+\.so$/.exec(name.slice(prefix.length))?.[1];
                if (abi) architectures.add(abi);
            }
        }
        if (!contents.get(manifest) || !architectures.size || !settingsPath?.startsWith(prefix + 'assets/'))
            error(
                'FORGE_NATIVE_PACKAGE_LAYOUT',
                'Expected the Android manifest, native libraries and packaged Creator settings.',
            );
    } else {
        const plist =
            format === '.ipa' ? files.find((name) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(name)) : 'Info.plist';
        const appRoot = plist?.slice(0, -'Info.plist'.length);
        if (
            !plist ||
            !contents.get(plist) ||
            !settingsPath?.startsWith(appRoot) ||
            ![...executables].some((name) => name.startsWith(appRoot))
        )
            error(
                'FORGE_NATIVE_PACKAGE_LAYOUT',
                'Expected an iOS application with a Mach-O executable, Info.plist and packaged Creator settings.',
            );
    }
    const expected = [...Object.values(layout?.features ?? {}), ...Object.values(layout?.resourceBundles ?? {})];
    const remote = settings?.assets?.remoteBundles ?? [];
    const preloads = settings?.assets?.preloadBundles ?? [];
    if (
        !Array.isArray(remote) ||
        !remote.every((name) => typeof name === 'string' && name) ||
        !Array.isArray(preloads) ||
        !preloads.every((item) => {
            const name = typeof item === 'string' ? item : item?.bundle;
            return typeof name === 'string' && name;
        })
    ) {
        error('FORGE_NATIVE_PACKAGE_INVALID', 'Invalid remoteBundles or preloadBundles in Creator settings.');
        return { ok: false, channel, budget, diagnostics };
    }
    const localBundles = files
        .filter(
            (name) =>
                dataRoot !== undefined &&
                name.startsWith(dataRoot + 'assets/') &&
                /\/(?:cc\.)?config(?:\.[\w-]+)?\.json$/.test(name),
        )
        .map((name) => name.split('/').at(-2));
    for (const name of expected) {
        if (!localBundles.includes(name) && !remote.includes(name))
            error('FORGE_NATIVE_BUNDLE_MISSING', 'Missing native resource bundle ' + name);
    }
    const preload = preloads.map((entry) => (typeof entry === 'string' ? entry : entry.bundle));
    if (
        layout?.preloadBundles &&
        (preload.length !== layout.preloadBundles.length ||
            !layout.preloadBundles.every((name) => preload.includes(name)))
    )
        error('FORGE_BUILD_PRELOAD_MISMATCH', 'Unexpected native preload bundles: ' + preload.join(', '));
    if (totalBytes > budget.totalMaxBytes)
        error('FORGE_BUNDLE_BUDGET_TOTAL_EXCEEDED', 'Native package exceeds the configured total byte budget.');
    return {
        ok: diagnostics.length === 0,
        channel,
        format,
        budget,
        totalBytes,
        unpackedBytes,
        architectures: [...architectures],
        localBundles,
        preloadedBundles: preload,
        diagnostics,
    };
}
