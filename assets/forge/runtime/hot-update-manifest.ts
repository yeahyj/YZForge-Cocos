import type { HotUpdateValidatorOptions } from './pal-native';
export interface HotUpdateFileEntry {
    readonly path: string;
    readonly sizeBytes: number;
    readonly checksum: string;
}

export interface HotUpdateBundleEntry {
    readonly bundle: string;
    readonly version: string;
    readonly required: boolean;
    readonly dependencies?: readonly string[];
    readonly files: readonly HotUpdateFileEntry[];
}

export interface HotUpdateReleaseManifest {
    readonly releaseId: string;
    readonly minClientVersion: string;
    readonly maxClientVersion?: string;
    readonly assetFormatVersion: number;
    readonly bundles: readonly HotUpdateBundleEntry[];
    readonly signature: string;
}

function compareSemver(a: string, b: string): number {
    const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
    const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
}

export function canonicalizeManifestForSignature(manifest: HotUpdateReleaseManifest): string {
    return JSON.stringify({
        releaseId: manifest.releaseId,
        minClientVersion: manifest.minClientVersion,
        maxClientVersion: manifest.maxClientVersion ?? null,
        assetFormatVersion: manifest.assetFormatVersion,
        bundles: manifest.bundles.map((b) => ({
            bundle: b.bundle,
            version: b.version,
            required: b.required,
            dependencies: b.dependencies ?? [],
            files: b.files.map((f) => ({ path: f.path, sizeBytes: f.sizeBytes, checksum: f.checksum })),
        })),
    });
}

export function validateReleaseManifest(
    manifest: HotUpdateReleaseManifest,
    options: Pick<HotUpdateValidatorOptions, 'verifySignature' | 'assetFormatVersion' | 'clientVersion'>,
): {
    ok: boolean;
    reason?: 'invalid-signature' | 'incompatible-client' | 'invalid-dependency';
} {
    const canonical = canonicalizeManifestForSignature(manifest);
    if (!options.verifySignature(canonical, manifest.signature)) {
        return { ok: false, reason: 'invalid-signature' };
    }
    if (manifest.assetFormatVersion !== options.assetFormatVersion) {
        return { ok: false, reason: 'incompatible-client' };
    }
    if (compareSemver(options.clientVersion, manifest.minClientVersion) < 0) {
        return { ok: false, reason: 'incompatible-client' };
    }
    if (manifest.maxClientVersion && compareSemver(options.clientVersion, manifest.maxClientVersion) > 0) {
        return { ok: false, reason: 'incompatible-client' };
    }

    const bundleNames = new Set(manifest.bundles.map((b) => b.bundle));
    const segment = (name: string) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name);
    if (!segment(manifest.releaseId) || bundleNames.size !== manifest.bundles.length)
        return { ok: false, reason: 'invalid-dependency' };
    for (const b of manifest.bundles) {
        if (
            !segment(b.bundle) ||
            b.bundle === 'manifest.json' ||
            new Set(b.files.map((f) => f.path)).size !== b.files.length ||
            b.files.some(
                (f) => !f.path.split('/').every(segment) || !Number.isSafeInteger(f.sizeBytes) || f.sizeBytes < 0,
            )
        )
            return { ok: false, reason: 'invalid-dependency' };
        for (const dep of b.dependencies ?? []) {
            if (!bundleNames.has(dep)) {
                return { ok: false, reason: 'invalid-dependency' };
            }
        }
    }
    return { ok: true };
}
