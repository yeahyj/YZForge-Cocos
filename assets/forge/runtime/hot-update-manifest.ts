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

type ManifestCheck =
    | { ok: true; bundles: HotUpdateBundleEntry[]; canonical: string }
    | { ok: false; reason: 'invalid-signature' | 'incompatible-client' | 'invalid-dependency' };

const segment = (name: string) => typeof name === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name);
const version = (name: string) =>
    typeof name === 'string' &&
    /^\d+(?:\.\d+)*$/.test(name) &&
    name.split('.').every((part) => Number.isSafeInteger(Number(part)));

function validFiles(files: readonly HotUpdateFileEntry[]): boolean {
    if (!Array.isArray(files)) return false;
    const paths = new Set(files.map((file) => file?.path));
    if (paths.size !== files.length) return false;
    for (const file of files) {
        if (
            !file ||
            typeof file.path !== 'string' ||
            !Number.isSafeInteger(file.sizeBytes) ||
            file.sizeBytes < 0 ||
            typeof file.checksum !== 'string' ||
            !file.checksum
        )
            return false;
        const parts = file.path.split('/');
        if (!parts.every(segment)) return false;
        // 同一路径不能同时是文件和另一个文件的父目录。
        for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i + 1)) {
            if (paths.has(file.path.slice(0, i))) return false;
        }
    }
    return true;
}

/** 验证全部依赖（含未选中的可选包），同时给出依赖优先的安装顺序。 */
export function validateReleaseManifest(
    manifest: HotUpdateReleaseManifest,
    options: Pick<HotUpdateValidatorOptions, 'verifySignature' | 'assetFormatVersion' | 'clientVersion'>,
    extras: readonly string[] = [],
): ManifestCheck {
    const invalid = { ok: false, reason: 'invalid-dependency' } as const;
    if (!manifest || !segment(manifest.releaseId) || !Array.isArray(manifest.bundles)) return invalid;
    const byName = new Map<string, HotUpdateBundleEntry>();
    const required: string[] = [];
    for (const bundle of manifest.bundles) {
        if (
            !bundle ||
            !segment(bundle.bundle) ||
            bundle.bundle === 'manifest.json' ||
            byName.has(bundle.bundle) ||
            typeof bundle.required !== 'boolean' ||
            typeof bundle.version !== 'string' ||
            !bundle.version ||
            (bundle.dependencies !== undefined && !Array.isArray(bundle.dependencies)) ||
            !validFiles(bundle.files)
        )
            return invalid;
        byName.set(bundle.bundle, bundle);
        if (bundle.required) required.push(bundle.bundle);
    }
    let canonical: string;
    try {
        canonical = canonicalizeManifestForSignature(manifest);
        if (
            !manifest.signature ||
            typeof manifest.signature !== 'string' ||
            options.verifySignature(canonical, manifest.signature) !== true
        )
            return { ok: false, reason: 'invalid-signature' };
    } catch {
        return { ok: false, reason: 'invalid-signature' };
    }
    const maximum = manifest.maxClientVersion;
    if (
        manifest.assetFormatVersion !== options.assetFormatVersion ||
        !version(options.clientVersion) ||
        !version(manifest.minClientVersion) ||
        compareSemver(options.clientVersion, manifest.minClientVersion) < 0 ||
        (maximum !== undefined && (!version(maximum) || compareSemver(options.clientVersion, maximum) > 0))
    )
        return { ok: false, reason: 'incompatible-client' };

    const done = new Set<string>(),
        visiting = new Set<string>();
    const bundles: HotUpdateBundleEntry[] = [];
    const visit = (root: string, install: boolean) => {
        const stack = [{ name: root, next: 0 }];
        while (stack.length) {
            const top = stack[stack.length - 1];
            if (done.has(top.name)) {
                stack.pop();
                continue;
            }
            const entry = byName.get(top.name);
            if (!entry) return false;
            visiting.add(top.name);
            const dependencies = entry.dependencies;
            if (dependencies && top.next < dependencies.length) {
                const name = dependencies[top.next++];
                if (visiting.has(name)) return false;
                if (!done.has(name)) stack.push({ name, next: 0 });
                continue;
            }
            stack.pop();
            visiting.delete(top.name);
            done.add(top.name);
            if (install) bundles.push(entry);
        }
        return true;
    };
    for (const root of [...required, ...extras]) if (!visit(root, true)) return invalid;
    for (const root of byName.keys()) if (!done.has(root) && !visit(root, false)) return invalid;
    return { ok: true, bundles, canonical };
}
