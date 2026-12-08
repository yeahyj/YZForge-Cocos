import type {
    PersistFlushFailure,
    PersistFlushReport,
    PersistKey,
    PersistReadResult,
    PersistStoreContract,
    StorageBackend,
} from '../contracts';
import { assertSessionStorageBackend } from './web-storage-writer';
import { forgeInvariant } from './errors';
import { NamespaceJournal } from './storage-journal';
import { hasReadValue, readDualSlot, slotPaths, writeDualSlot } from './storage-envelope';

export interface PersistStoreOptions {
    /** Engine frame boundary, with a host-frame or next-task fallback for standalone callers. */
    readonly scheduleEndOfFrame?: (flushCallback: () => void) => (() => void) | void;
    readonly onFlushError?: (failure: PersistFlushFailure) => void;
}

interface DirtyEntry {
    key: PersistKey<unknown>;
    value: unknown;
    seq: number;
    token: object;
}

export class PersistStore implements PersistStoreContract {
    private readonly cache = new Map<string, { value: unknown; seq: number; token: object }>();
    private readonly journal: NamespaceJournal;
    private readonly reader = { getItem: (slot: string) => this.journal.getItem(this.backend, slot) };
    private readonly dirty = new Map<string, DirtyEntry>();
    private readonly children = new Map<string, PersistStore>();
    private parent?: PersistStore;
    private flushScheduled = false;
    private cancelScheduled: (() => void) | null = null;
    private disposed = false;
    private readonly scheduleEndOfFrame: (cb: () => void) => (() => void) | void;

    constructor(
        private readonly prefix: string,
        private readonly backend: StorageBackend,
        private readonly options: PersistStoreOptions = {},
    ) {
        assertSessionStorageBackend(backend);
        this.journal = NamespaceJournal.open(backend, prefix);
        this.scheduleEndOfFrame =
            options.scheduleEndOfFrame ??
            ((cb) => {
                const timer = setTimeout(cb, 0);
                return () => clearTimeout(timer);
            });
    }

    get pendingCount(): number {
        let count = this.dirty.size;
        for (const child of this.children.values()) count += child.pendingCount;
        return count;
    }

    in(namespace: string): PersistStore {
        forgeInvariant(!this.disposed, 'FORGE_STORAGE_DISPOSED', 'PersistStore is disposed');
        forgeInvariant(
            typeof namespace === 'string' && namespace.length > 0 && namespace.length <= 128,
            'FORGE_STORAGE_NAMESPACE_INVALID',
            'Namespace must be 1..128 characters',
        );
        const prefix = `${this.prefix}@ns/${encodeURIComponent(namespace)}/`;
        const existing = this.children.get(prefix);
        if (existing) return existing;
        const child = new PersistStore(prefix, this.backend, this.options);
        child.parent = this;
        this.children.set(prefix, child);
        return child;
    }

    private cached(id: string) {
        const entry = this.cache.get(id);
        return entry && entry.token === this.journal.cacheToken(id) ? entry : undefined;
    }

    private remember(id: string, value: unknown, seq: number): void {
        this.cache.set(id, { value, seq, token: this.journal.cacheToken(id) });
    }

    read<T>(key: PersistKey<T>): PersistReadResult<T> {
        const pending = this.dirty.get(key.id);
        if (pending) {
            return Object.freeze({
                status: 'loaded',
                value: pending.value as T,
                seq: pending.seq,
            });
        }
        const result = readDualSlot(this.reader, this.prefix, key);
        if (hasReadValue(result)) {
            this.remember(key.id, result.value, result.seq);
        } else this.cache.delete(key.id);
        return result;
    }

    get<T>(key: PersistKey<T>): T {
        const cached = this.dirty.get(key.id) ?? this.cached(key.id);
        if (cached !== undefined) {
            return cached.value as T;
        }
        const res = this.read(key);
        forgeInvariant(
            res.status !== 'incompatible',
            'FORGE_STORAGE_INCOMPATIBLE',
            `Save "${key.id}" requires a newer client version`,
        );
        if (!hasReadValue(res)) {
            // Non-critical preferences fall back to defaultValue while read() preserves `corrupted` diagnostic
            const fallback = key.defaultValue();
            this.remember(key.id, fallback, 0);
            return fallback;
        }
        return res.value;
    }

    set<T>(key: PersistKey<T>, value: T): void {
        forgeInvariant(!this.disposed, 'FORGE_STORAGE_DISPOSED', 'PersistStore is disposed');
        forgeInvariant(key.validate(value), 'FORGE_STORAGE_INVALID', `Invalid value for PersistKey "${key.id}"`);
        const existingSeq = this.dirty.get(key.id)?.seq ?? this.cached(key.id)?.seq ?? this.resolveDiskSeq(key);
        const nextSeq = existingSeq + 1;
        this.dirty.set(key.id, {
            key: key as PersistKey<unknown>,
            value,
            seq: nextSeq,
            token: this.journal.cacheToken(key.id),
        });
        this.armEndOfFrameFlush();
    }

    private resolveDiskSeq<T>(key: PersistKey<T>): number {
        const disk = readDualSlot(this.reader, this.prefix, key);
        forgeInvariant(
            disk.status !== 'incompatible',
            'FORGE_STORAGE_INCOMPATIBLE',
            `Cannot overwrite newer version save "${key.id}"`,
        );
        return hasReadValue(disk) ? disk.seq : 0;
    }

    private armEndOfFrameFlush(): void {
        if (this.flushScheduled || this.disposed) return;
        this.flushScheduled = true;
        const cancel = this.scheduleEndOfFrame(() => {
            this.flushScheduled = false;
            this.cancelScheduled = null;
            if (!this.disposed && this.dirty.size > 0) {
                const report = this.flush(false);
                for (let i = 0; i < report.failures.length; i++) {
                    this.options.onFlushError?.(report.failures[i]);
                }
            }
        });
        this.cancelScheduled = typeof cancel === 'function' ? cancel : null;
    }

    flush(includeDescendants = true): PersistFlushReport {
        const flushedKeys: string[] = [];
        const failures: PersistFlushFailure[] = [];
        this.flushInto(this.prefix, includeDescendants, flushedKeys, failures);
        return Object.freeze({ flushedKeys: Object.freeze(flushedKeys), failures: Object.freeze(failures) });
    }

    private flushInto(
        basePrefix: string,
        includeDescendants: boolean,
        flushedKeys: string[],
        failures: PersistFlushFailure[],
    ): void {
        const entries = Array.from(this.dirty.values());
        this.dirty.clear();
        for (const item of entries) {
            const keyId = this.prefix.slice(basePrefix.length) + item.key.id;
            try {
                this.journal.replay(this.backend);
                const seq =
                    item.token === this.journal.cacheToken(item.key.id)
                        ? item.seq
                        : Math.max(item.seq, this.resolveDiskSeq(item.key) + 1);
                writeDualSlot(this.backend, this.prefix, item.key, item.value, seq);
                this.journal.invalidate(item.key.id);
                this.remember(item.key.id, item.value, seq);
                flushedKeys.push(keyId);
            } catch (error) {
                // Retain dirty entry so caller or next flush can retry without losing latest in-memory value
                if (!this.dirty.has(item.key.id)) {
                    this.dirty.set(item.key.id, item);
                }
                failures.push(Object.freeze({ keyId, error }));
            }
        }

        if (this.dirty.size === 0) {
            this.cancelScheduled?.();
            this.cancelScheduled = null;
            this.flushScheduled = false;
        }
        if (includeDescendants) {
            for (const child of this.children.values()) child.flushInto(basePrefix, true, flushedKeys, failures);
        }
    }

    remove<T>(key: PersistKey<T>): void {
        forgeInvariant(!this.disposed, 'FORGE_STORAGE_DISPOSED', 'PersistStore is disposed');
        this.journal.replay(this.backend);
        const paths = slotPaths(this.prefix, key.id);
        this.backend.removeItem(paths.backup);
        this.backend.removeItem(paths.primary);
        this.dirty.delete(key.id);
        this.cache.delete(key.id);
        this.journal.invalidate(key.id);
    }

    dispose(): void {
        if (this.disposed) return;
        const [failure] = this.flush().failures;
        if (failure) throw failure.error;
        this.release();
    }

    private release(): void {
        for (const child of this.children.values()) child.release();
        this.parent?.children.delete(this.prefix);
        this.parent = undefined;
        this.disposed = true;
    }
}

/**
 * Synchronous dual-slot `PersistStoreContract` adapter: flushes every mutation immediately
 * to `StorageBackend` (with `@backup/` recovery) and throws `FORGE_STORAGE_WRITE_FAILED`
 * without leaving dirty cache entries when underlying disk writes fail.
 */
export class ImmediatePersistStore implements PersistStoreContract {
    private store: PersistStore;

    constructor(
        readonly prefix: string,
        readonly backend: StorageBackend,
    ) {
        this.store = new PersistStore(prefix, backend, { scheduleEndOfFrame: () => {} });
    }

    get pendingCount(): number {
        return this.store.pendingCount;
    }

    in(namespace: string): PersistStoreContract {
        forgeInvariant(
            typeof namespace === 'string' && namespace.length > 0 && namespace.length <= 128,
            'FORGE_STORAGE_NAMESPACE_INVALID',
            'Namespace must be 1..128 characters',
        );
        return new ImmediatePersistStore(`${this.prefix}@ns/${encodeURIComponent(namespace)}/`, this.backend);
    }

    read<T>(key: PersistKey<T>) {
        return this.store.read(key);
    }

    get<T>(key: PersistKey<T>): T {
        return this.store.get(key);
    }

    set<T>(key: PersistKey<T>, value: T): void {
        this.store.set(key, value);
        const report = this.store.flush();
        if (report.failures.length > 0) {
            this.store = new PersistStore(this.prefix, this.backend, { scheduleEndOfFrame: () => {} });
            throw report.failures[0].error;
        }
    }

    flush(includeDescendants = true): PersistFlushReport {
        return this.store.flush(includeDescendants);
    }

    remove<T>(key: PersistKey<T>): void {
        this.store.remove(key);
    }

    dispose(): void {
        this.store.dispose();
    }
}
