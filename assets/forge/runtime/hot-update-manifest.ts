import type { HotUpdateValidatorOptions } from './pal-native';
/** 签名清单中一个可下载的资源文件。 */
export interface HotUpdateFileEntry {
    /** 文件在该分包内的相对路径。 */
    readonly path: string;
    /** 文件预期长度，单位字节。 */
    readonly sizeBytes: number;
    /** 内容摘要，须与传入的 digest 算法匹配。 */
    readonly checksum: string;
}

/** 热更新清单中的一个分包及其依赖。 */
export interface HotUpdateBundleEntry {
    /** 清单内唯一的分包名。 */
    readonly bundle: string;
    /** 此分包的版本标识。 */
    readonly version: string;
    /** 是否随版本必须安装。 */
    readonly required: boolean;
    /** 安装此包时也需要就绪的分包名称。 */
    readonly dependencies?: readonly string[];
    /** 属于该分包的文件及完整性信息。 */
    readonly files: readonly HotUpdateFileEntry[];
}

/** 原生热更新的签名发布清单，用于判断客户端兼容性和校验资源。 */
export interface HotUpdateReleaseManifest {
    /** 唯一标识该次发布的版本号。 */
    readonly releaseId: string;
    /** 允许安装此发布的最低客户端版本。 */
    readonly minClientVersion: string;
    /** 可选的最高兼容客户端版本。 */
    readonly maxClientVersion?: string;
    /** 资源格式版本，须与客户端支持的版本一致。 */
    readonly assetFormatVersion: number;
    /** 此发布包含的必需和可选分包。 */
    readonly bundles: readonly HotUpdateBundleEntry[];
    /** 发布端对规范化清单内容的签名。 */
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

/** 用固定的字段结构序列化发布清单，返回签名及验签使用的文本，签名本身不参与计算。 */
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

/** 在下载前校验发布清单的签名、版本兼容性与依赖关系，返回结果或失败原因。 */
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
