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

export interface HotUpdateFsAdapter {
    readFile(path: string): Uint8Array | null;
    writeFile(path: string, content: Uint8Array): void;
    listReleaseIds?(): readonly string[];
    removePath(path: string): void;
}

export interface HotUpdateStatePointer {
    readonly revision: number;
    readonly activeReleaseId: string | null;
    readonly previousReleaseId: string | null;
    readonly pendingVerification: boolean;
    readonly bootAttempts: number;
}

export interface HotUpdateValidatorOptions {
    readonly clientVersion: string;
    readonly assetFormatVersion: number;
    readonly fs: HotUpdateFsAdapter;
    readonly downloadFile: (releaseId: string, bundle: string, filePath: string) => Promise<Uint8Array>;
    /** Computes the content digest used by the signed manifest. */
    readonly digest: (bytes: Uint8Array) => string;
    readonly verifySignature: (canonicalPayload: string, signature: string) => boolean;
    readonly maxBootAttemptsBeforeRollback?: number;
}

export interface HotUpdateApplyResult {
    readonly status: 'activated' | 'superseded' | 'up-to-date' | 'incompatible-client' | 'invalid-signature' | 'failed';
    readonly activeReleaseId: string | null;
    readonly downloadedBundles: readonly string[];
    readonly reusedFiles: number;
    readonly downloadedFiles: number;
    readonly error?: string;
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

const POINTER_PRIMARY_PATH = 'hotupdate/active-pointer.json';

const POINTER_BACKUP_PATH = 'hotupdate/active-pointer.backup.json';

const POINTER_ROLLBACK_ANCHOR_PATH = 'hotupdate/active-pointer.prev.json';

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

    constructor(private readonly opts: HotUpdateValidatorOptions) {
        this.maxBootAttempts = Math.max(1, opts.maxBootAttemptsBeforeRollback ?? 2);
    }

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

    validateManifest(manifest: HotUpdateReleaseManifest): {
        ok: boolean;
        reason?: 'invalid-signature' | 'incompatible-client' | 'invalid-dependency';
    } {
        const canonical = canonicalizeManifestForSignature(manifest);
        if (!this.opts.verifySignature(canonical, manifest.signature)) {
            return { ok: false, reason: 'invalid-signature' };
        }
        if (manifest.assetFormatVersion !== this.opts.assetFormatVersion) {
            return { ok: false, reason: 'incompatible-client' };
        }
        if (compareSemver(this.opts.clientVersion, manifest.minClientVersion) < 0) {
            return { ok: false, reason: 'incompatible-client' };
        }
        if (manifest.maxClientVersion && compareSemver(this.opts.clientVersion, manifest.maxClientVersion) > 0) {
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

    /** Staged files can be reused after interruption. Activation requires the original pointer revision. */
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
                    check.reason === 'invalid-signature'
                        ? 'invalid-signature'
                        : check.reason === 'incompatible-client'
                          ? 'incompatible-client'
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
            const saved = this.readText(this.manifestPath(manifest.releaseId));
            if (
                !saved ||
                canonicalizeManifestForSignature(JSON.parse(saved)) !== canonicalizeManifestForSignature(manifest)
            )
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
                    const payload = await this.opts.downloadFile(manifest.releaseId, b.bundle, f.path);
                    if (payload.byteLength !== f.sizeBytes || this.opts.digest(payload) !== f.checksum) {
                        throw new ForgeError(
                            'FORGE_HOTUPDATE_CORRUPT_FILE',
                            `Digest mismatch on ${b.bundle}/${f.path} in release ${manifest.releaseId}`,
                        );
                    }
                    this.opts.fs.writeFile(dest, payload);
                    downloadedFiles++;
                    bundleFetchedAny = true;
                }
                if (bundleFetchedAny) {
                    downloadedBundles.push(b.bundle);
                }
            }

            // Final whole-release verification before touching active pointer!
            if (!this.verifyReleaseIntegrity(manifest, orderedBundles)) {
                throw new ForgeError(
                    'FORGE_HOTUPDATE_VERIFY_FAILED',
                    'Staged release failed whole-version verification',
                );
            }

            const current = this.readPointer();
            if (current.revision !== pointer.revision) {
                return {
                    status: 'superseded',
                    activeReleaseId: current.activeReleaseId,
                    downloadedBundles,
                    reusedFiles,
                    downloadedFiles,
                };
            }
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

    /** Verify the active release before mounting its bundles. */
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

    confirmBootHealthy(): void {
        const ptr = this.readPointer();
        if (!ptr.activeReleaseId || !ptr.pendingVerification) return;
        this.writePointerAtomically({
            ...ptr,
            pendingVerification: false,
            bootAttempts: 0,
        });
    }

    /** Called between update passes. Neither pointer target may be reclaimed. */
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
