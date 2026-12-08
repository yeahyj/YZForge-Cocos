import { computeChecksum } from '../core/storage';
import { ForgeError, forgeInvariant } from '../core/errors';
export {
    type AndroidBackRouterOptions,
    AndroidBackRouter,
    type NativeBridgeEnvelope,
    type DeliveredNativeEvent,
    type NativeOrderedEventBridgeOptions,
    NativeOrderedEventBridge,
} from './native-events';

import {
    canonicalizeManifestForSignature,
    validateReleaseManifest,
    type HotUpdateFileEntry,
    type HotUpdateReleaseManifest,
    type HotUpdateBundleEntry,
} from './hot-update-manifest';
export {
    canonicalizeManifestForSignature,
    type HotUpdateFileEntry,
    type HotUpdateBundleEntry,
    type HotUpdateReleaseManifest,
} from './hot-update-manifest';

/** 热更新对本地文件系统所需的读、写和清理接口。 */
export interface HotUpdateFsAdapter {
    /** 读取文件字节，不存在返回 null。 */
    readFile(path: string): Uint8Array | null;
    /** 将完整字节内容写入给定路径。 */
    writeFile(path: string, content: Uint8Array): void;
    /** 列出已保存的发布标识，供清理旧版本。 */
    listReleaseIds?(): readonly string[];
    /** 移除指定的文件或版本目录。 */
    removePath(path: string): void;
}

/** 持久记录当前生效版本、回滚版本与启动验收进度。 */
export interface HotUpdateStatePointer {
    /** 指针更新的修订号。 */
    readonly revision: number;
    /** 当前生效的发布标识，null 表示无活动热更。 */
    readonly activeReleaseId: string | null;
    /** 可回退到的前一版本标识。 */
    readonly previousReleaseId: string | null;
    /** 当前版本是否仍在等待启动成功确认。 */
    readonly pendingVerification: boolean;
    /** 切换到该版本后尚未确认成功的启动尝试次数。 */
    readonly bootAttempts: number;
}

/** 为原生热更新指定版本边界、下载、文件存储和签名校验方式。 */
export interface HotUpdateValidatorOptions {
    /** 正在运行的客户端版本。 */
    readonly clientVersion: string;
    /** 此客户端可读取的资源格式版本。 */
    readonly assetFormatVersion: number;
    /** 保存暂存文件和生效指针的本地文件系统。 */
    readonly fs: HotUpdateFsAdapter;
    /** 按发布标识、分包和包内路径下载单个文件，返回原始字节。 */
    readonly downloadFile: (releaseId: string, bundle: string, filePath: string) => Promise<Uint8Array>;
    /** 对本地或下载内容按签名清单指定的算法计算摘要。 */
    readonly digest: (bytes: Uint8Array) => string;
    /** 验证规范化清单文本及其签名，校验成功返回 true。 */
    readonly verifySignature: (canonicalPayload: string, signature: string) => boolean;
    /** 未确认启动成功时允许的尝试次数，默认 2。 */
    readonly maxBootAttemptsBeforeRollback?: number;
}

/** 一次下载并激活版本的处理结果，包含复用情况与错误信息。 */
export interface HotUpdateApplyResult {
    /** 区分已激活、被其他请求替代、已是当前版本、客户端不兼容、签名无效及失败。 */
    readonly status: 'activated' | 'superseded' | 'up-to-date' | 'incompatible-client' | 'invalid-signature' | 'failed';
    /** 操作结束时正在生效的发布标识。 */
    readonly activeReleaseId: string | null;
    /** 本次处理时记录的下载分包名。 */
    readonly downloadedBundles: readonly string[];
    /** 本次校验通过并复用的文件数。 */
    readonly reusedFiles: number;
    /** 本次实际下载的文件数。 */
    readonly downloadedFiles: number;
    /** 失败时的诊断信息。 */
    readonly error?: string;
}

const POINTER_PRIMARY_PATH = 'hotupdate/active-pointer.json';

const POINTER_BACKUP_PATH = 'hotupdate/active-pointer.backup.json';

const POINTER_ROLLBACK_ANCHOR_PATH = 'hotupdate/active-pointer.prev.json';

/** 校验清单、分阶段下载和激活版本，并在启动失败时支持回滚。 */
export class HotUpdateValidator {
    private readonly maxBootAttempts: number;
    private readonly encoder = new TextEncoder();
    private readonly decoder = new TextDecoder();
    private staging: Promise<unknown> = Promise.resolve();
    private readText(path: string): string | null {
        const bytes = this.opts.fs.readFile(path);
        return bytes === null ? null : this.decoder.decode(bytes);
    }
    private writeText(path: string, text: string): void {
        this.opts.fs.writeFile(path, this.encoder.encode(text));
    }

    /** 传入客户端信息、文件系统、下载、摘要计算及验签方法。 */
    constructor(private readonly opts: HotUpdateValidatorOptions) {
        this.maxBootAttempts = Math.max(1, opts.maxBootAttemptsBeforeRollback ?? 2);
    }

    /** 读取当前生效指针，主记录不可用时尝试恢复记录。 */
    readPointer(): HotUpdateStatePointer {
        for (const p of [POINTER_PRIMARY_PATH, POINTER_BACKUP_PATH, POINTER_ROLLBACK_ANCHOR_PATH]) {
            const raw = this.readText(p);
            if (!raw) continue;
            try {
                const parsed = JSON.parse(raw) as HotUpdateStatePointer & { checksum?: string };
                const { checksum, ...body } = parsed;
                if (checksum === computeChecksum(JSON.stringify(body))) {
                    return { ...body, revision: body.revision ?? 0 };
                }
            } catch {
                /* Fall back to backup / rollback anchor pointer */
            }
        }
        return {
            revision: 0,
            activeReleaseId: null,
            previousReleaseId: null,
            pendingVerification: false,
            bootAttempts: 0,
        };
    }

    private writePointerAtomically(next: Omit<HotUpdateStatePointer, 'revision'>): void {
        const envelope = (body: HotUpdateStatePointer) =>
            JSON.stringify({ ...body, checksum: computeChecksum(JSON.stringify(body)) });
        const current = this.readPointer();
        const previous = envelope(current);
        const updated = envelope({ ...next, revision: current.revision + 1 });
        const fs = this.opts.fs;
        if (this.readText(POINTER_ROLLBACK_ANCHOR_PATH) !== previous) {
            this.writeText(POINTER_ROLLBACK_ANCHOR_PATH, previous);
        }
        if (this.readText(POINTER_BACKUP_PATH) !== previous) {
            this.writeText(POINTER_BACKUP_PATH, previous);
        }
        try {
            this.writeText(POINTER_PRIMARY_PATH, updated);
            this.writeText(POINTER_BACKUP_PATH, updated);
        } catch (error) {
            try {
                this.writeText(POINTER_PRIMARY_PATH, previous);
            } catch {
                try {
                    fs.removePath(POINTER_PRIMARY_PATH);
                } catch {
                    /* Primary already absent or unreadable; checksum fallback reads backup/anchor */
                }
                try {
                    if (this.readText(POINTER_BACKUP_PATH) !== previous) {
                        this.writeText(POINTER_BACKUP_PATH, previous);
                    }
                } catch {
                    /* `POINTER_ROLLBACK_ANCHOR_PATH` still preserves verified `previous` */
                }
            }
            throw error;
        }
        try {
            fs.removePath(POINTER_ROLLBACK_ANCHOR_PATH);
        } catch {
            /* Optional cleanup */
        }
    }

    private selectBundles(manifest: HotUpdateReleaseManifest, optional: readonly string[] = []) {
        const byName = new Map(manifest.bundles.map((bundle) => [bundle.bundle, bundle]));
        const selected = new Map<string, HotUpdateBundleEntry>();
        const visiting = new Set<string>();
        const visit = (name: string) => {
            if (selected.has(name)) return;
            const entry = byName.get(name);
            forgeInvariant(
                entry && !visiting.has(name),
                'FORGE_HOTUPDATE_DEPENDENCY',
                'Invalid bundle dependency: ' + name,
            );
            visiting.add(name);
            for (const dep of entry.dependencies ?? []) visit(dep);
            visiting.delete(name);
            selected.set(name, entry);
        };
        for (const entry of manifest.bundles) if (entry.required) visit(entry.bundle);
        for (const name of optional) visit(name);
        return Array.from(selected.values());
    }

    private checkInstalledRelease(releaseId: string): boolean {
        try {
            const raw = this.readText(this.manifestPath(releaseId));
            if (!raw) return false;
            const m = JSON.parse(raw) as HotUpdateReleaseManifest;
            return (
                m.releaseId === releaseId &&
                this.validateManifest(m).ok &&
                this.verifyReleaseIntegrity(m, this.selectBundles(m))
            );
        } catch {
            return false;
        }
    }

    /** 检查签名、客户端版本、资源格式及分包依赖，返回检查结论。 */
    validateManifest(manifest: HotUpdateReleaseManifest) {
        return validateReleaseManifest(manifest, this.opts);
    }

    private fileStagePath(releaseId: string, bundle: string, filePath: string): string {
        return `hotupdate/releases/${releaseId}/${bundle}/${filePath}`;
    }

    private manifestPath(releaseId: string): string {
        return `hotupdate/releases/${releaseId}/manifest.json`;
    }

    private verifyReleaseIntegrity(
        manifest: HotUpdateReleaseManifest,
        bundlesToCheck: readonly HotUpdateBundleEntry[],
    ): boolean {
        for (const b of bundlesToCheck) {
            for (const f of b.files) {
                const content = this.opts.fs.readFile(this.fileStagePath(manifest.releaseId, b.bundle, f.path));
                if (content === null) return false;
                if (content.byteLength !== f.sizeBytes) return false;
                if (this.opts.digest(content) !== f.checksum) return false;
            }
        }
        return true;
    }

    /** 准备并校验必需分包及 extras 指定的可选分包，全部就绪后切换指针，返回应用结果。 */
    stageAndActivate(
        manifest: HotUpdateReleaseManifest,
        extras: readonly string[] = [],
    ): Promise<HotUpdateApplyResult> {
        const run = this.staging.then(() => this.stage(manifest, extras));
        this.staging = run.catch(() => {});
        return run;
    }

    private async stage(
        manifest: HotUpdateReleaseManifest,
        extraOptionalBundles: readonly string[] = [],
    ): Promise<HotUpdateApplyResult> {
        const check = this.validateManifest(manifest);
        if (!check.ok) {
            return {
                status:
                    check.reason === 'invalid-signature' || check.reason === 'incompatible-client'
                        ? check.reason
                        : 'failed',
                activeReleaseId: this.readPointer().activeReleaseId,
                downloadedBundles: [],
                reusedFiles: 0,
                downloadedFiles: 0,
                error: check.reason,
            };
        }

        const pointer = this.readPointer();
        let orderedBundles: HotUpdateBundleEntry[];
        try {
            orderedBundles = this.selectBundles(manifest, extraOptionalBundles);
        } catch {
            return {
                status: 'failed',
                activeReleaseId: pointer.activeReleaseId,
                downloadedBundles: [],
                reusedFiles: 0,
                downloadedFiles: 0,
                error: 'invalid-dependency',
            };
        }

        if ([pointer.activeReleaseId, pointer.previousReleaseId].includes(manifest.releaseId)) {
            let installed: string | undefined;
            try {
                const saved = this.readText(this.manifestPath(manifest.releaseId));
                if (saved) installed = canonicalizeManifestForSignature(JSON.parse(saved));
            } catch {
                /* An unreadable manifest cannot authorize replacement. */
            }
            if (installed !== canonicalizeManifestForSignature(manifest))
                return {
                    status: 'failed',
                    activeReleaseId: pointer.activeReleaseId,
                    downloadedBundles: [],
                    reusedFiles: 0,
                    downloadedFiles: 0,
                    error: 'An installed release ID cannot be reassigned',
                };
        }
        if (pointer.activeReleaseId === manifest.releaseId && this.verifyReleaseIntegrity(manifest, orderedBundles)) {
            return {
                status: 'up-to-date',
                activeReleaseId: pointer.activeReleaseId,
                downloadedBundles: [],
                reusedFiles: orderedBundles.reduce((sum, b) => sum + b.files.length, 0),
                downloadedFiles: 0,
            };
        }

        let reusedFiles = 0;
        let downloadedFiles = 0;
        const downloadedBundles: string[] = [];
        const staging = `hotupdate/staging/${manifest.releaseId}`;
        const superseded = (current: HotUpdateStatePointer): HotUpdateApplyResult => ({
            status: 'superseded',
            activeReleaseId: current.activeReleaseId,
            downloadedBundles,
            reusedFiles,
            downloadedFiles,
        });
        const downloads: Array<{ path: string; dest: string; file: HotUpdateFileEntry }> = [];

        try {
            for (const b of orderedBundles) {
                let bundleFetchedAny = false;
                for (const f of b.files) {
                    const dest = this.fileStagePath(manifest.releaseId, b.bundle, f.path);
                    const existing = this.opts.fs.readFile(dest);
                    if (
                        existing !== null &&
                        existing.byteLength === f.sizeBytes &&
                        this.opts.digest(existing) === f.checksum
                    ) {
                        reusedFiles++;
                        continue;
                    }
                    const path = `${staging}/f-${f.sizeBytes}-${encodeURIComponent(f.checksum)}/${b.bundle}/${f.path}`;
                    const cached = this.opts.fs.readFile(path);
                    downloads.push({ path, dest, file: f });
                    if (cached && cached.byteLength === f.sizeBytes && this.opts.digest(cached) === f.checksum) {
                        reusedFiles++;
                        continue;
                    }
                    const payload = await this.opts.downloadFile(manifest.releaseId, b.bundle, f.path);
                    const current = this.readPointer();
                    if (current.revision !== pointer.revision) return superseded(current);
                    if (payload.byteLength !== f.sizeBytes || this.opts.digest(payload) !== f.checksum) {
                        throw new ForgeError(
                            'FORGE_HOTUPDATE_CORRUPT_FILE',
                            `Digest mismatch on ${b.bundle}/${f.path} in release ${manifest.releaseId}`,
                        );
                    }
                    this.opts.fs.writeFile(path, payload);
                    downloadedFiles++;
                    bundleFetchedAny = true;
                }
                if (bundleFetchedAny) {
                    downloadedBundles.push(b.bundle);
                }
            }

            const current = this.readPointer();
            if (current.revision !== pointer.revision) return superseded(current);
            // No await between revision check, installation and publishing the pointer.
            for (const { path, dest, file } of downloads) {
                const bytes = this.opts.fs.readFile(path);
                forgeInvariant(
                    bytes && bytes.byteLength === file.sizeBytes && this.opts.digest(bytes) === file.checksum,
                    'FORGE_HOTUPDATE_VERIFY_FAILED',
                    'Invalid staged file: ' + path,
                );
                this.opts.fs.writeFile(dest, bytes);
            }
            forgeInvariant(
                this.verifyReleaseIntegrity(manifest, orderedBundles),
                'FORGE_HOTUPDATE_VERIFY_FAILED',
                'Installed bytes failed verification',
            );
            this.writeText(this.manifestPath(manifest.releaseId), JSON.stringify(manifest));

            this.writePointerAtomically({
                activeReleaseId: manifest.releaseId,
                previousReleaseId:
                    pointer.pendingVerification || pointer.activeReleaseId === manifest.releaseId
                        ? pointer.previousReleaseId
                        : pointer.activeReleaseId,
                pendingVerification: true,
                bootAttempts: 0,
            });

            try {
                this.opts.fs.removePath(staging);
            } catch {
                /* Already published. A later retry can reuse or discard verified staged files. */
            }
            return {
                status: 'activated',
                activeReleaseId: manifest.releaseId,
                downloadedBundles,
                reusedFiles,
                downloadedFiles,
            };
        } catch (err) {
            return {
                status: 'failed',
                activeReleaseId: this.readPointer().activeReleaseId,
                downloadedBundles,
                reusedFiles,
                downloadedFiles,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }

    /** 启动时检查当前版本并记录尝试次数，返回实际生效版本及是否发生回滚。 */
    onBootCheck(): { readonly activeReleaseId: string | null; readonly rolledBack: boolean } {
        const ptr = this.readPointer();
        if (!ptr.activeReleaseId) {
            return { activeReleaseId: null, rolledBack: false };
        }

        const exceededCrashBudget = ptr.pendingVerification && ptr.bootAttempts >= this.maxBootAttempts;
        if (exceededCrashBudget || !this.checkInstalledRelease(ptr.activeReleaseId)) {
            return this.rollback();
        }

        if (ptr.pendingVerification) {
            this.writePointerAtomically({
                ...ptr,
                bootAttempts: ptr.bootAttempts + 1,
            });
        }
        return { activeReleaseId: ptr.activeReleaseId, rolledBack: false };
    }

    /** 确认本次启动健康，清除待验证标记。 */
    confirmBootHealthy(): void {
        const ptr = this.readPointer();
        if (!ptr.activeReleaseId || !ptr.pendingVerification) return;
        this.writePointerAtomically({
            ...ptr,
            pendingVerification: false,
            bootAttempts: 0,
        });
    }

    /** 清理当前和可回滚版本之外的旧发布文件。 */
    async pruneReleases(): Promise<void> {
        const cleanup = this.staging.then(() => {
            const pointer = this.readPointer();
            for (const id of this.opts.fs.listReleaseIds?.() ?? []) {
                if (
                    /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id) &&
                    id !== pointer.activeReleaseId &&
                    id !== pointer.previousReleaseId
                )
                    this.opts.fs.removePath('hotupdate/releases/' + id);
            }
        });
        this.staging = cleanup.catch(() => {});
        await cleanup;
    }

    /** 尝试切回已校验的上一版本，返回最终激活的标识。 */
    rollback(): { readonly activeReleaseId: string | null; readonly rolledBack: boolean } {
        const ptr = this.readPointer();
        const fallbackId = ptr.previousReleaseId;
        const resolvedFallback = fallbackId && this.checkInstalledRelease(fallbackId) ? fallbackId : null;
        this.writePointerAtomically({
            activeReleaseId: resolvedFallback,
            previousReleaseId: null,
            pendingVerification: false,
            bootAttempts: 0,
        });
        return { activeReleaseId: resolvedFallback, rolledBack: ptr.activeReleaseId !== resolvedFallback };
    }
}
