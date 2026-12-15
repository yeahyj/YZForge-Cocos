import type {
    PersistFlushFailure,
    PersistFlushReport,
    PersistKey,
    PersistReadResult,
    PersistStoreContract,
    StorageBackend,
} from '../contracts';
import { assertSessionStorageBackend } from './web-storage-writer.ts';
import { forgeInvariant } from './errors.ts';
import { NamespaceJournal, type PreferenceRevision } from './storage-journal.ts';
import { hasReadValue, readDualSlot, slotPaths, writeDualSlot } from './storage-envelope.ts';

/** 仅供事务协调器创建草稿，草稿由事务同步写出并丢弃。 */
export const transactionDraft = Symbol('transactionDraft');
export const revokePreferences = Symbol('revokePreferences');
const releaseStore = Symbol('releaseStore');

/** 普通存档的帧末调度与刷盘失败通知。 */
export interface PersistStoreOptions {
    /** 登记一次帧末回调，合并同帧的多次写入。 */
    readonly scheduleEndOfFrame?: (flushCallback: () => void) => (() => void) | void;
    /** 每个刷盘失败的键都会传入一次，包含 keyId 和原始错误，便于定位及重试。 */
    readonly onFlushError?: (failure: PersistFlushFailure) => void;
}

/** 普通存储中尚待刷出的改动及用于识别过期缓存的标记。 */
interface DirtyEntry {
    /** 对应的业务键定义。 */
    key: PersistKey<unknown>;
    /** 等待写出的最新业务值。 */
    value: unknown;
    /** 此次计划写入的序号。 */
    seq: number;
    /** 登记改动时取得的缓存版本标记。 */
    token: PreferenceRevision;
}

/** 普通偏好或进度的存储。set 可合并到帧末，切换场景或退出时可用 flush 检查写入结果。 */
export class PersistStore implements PersistStoreContract {
    private readonly cache = new Map<
        string,
        {
            version: number;
            readMode?: PersistKey<unknown>['readMode'];
            value: unknown;
            seq: number;
            token: PreferenceRevision;
        }
    >();
    private readonly journal: NamespaceJournal;
    private readonly reader = { getItem: (slot: string) => this.journal.getItem(this.backend, slot) };
    private readonly dirty = new Map<string, DirtyEntry>();
    private readonly children = new Map<string, PersistStore>();
    private parent?: PersistStore;
    private flushScheduled = false;
    private cancelScheduled: (() => void) | null = null;
    private disposed = false;
    private closing = false;
    private readonly scheduleEndOfFrame: (cb: () => void) => (() => void) | void;

    /** 先传命名空间前缀，再传同步后端。可在第三个参数提供帧末调度及刷盘失败回调。 */
    constructor(
        private readonly prefix: string,
        private readonly backend: StorageBackend,
        private readonly options: PersistStoreOptions & { [transactionDraft]?: true } = {},
    ) {
        assertSessionStorageBackend(backend);
        this.journal = options[transactionDraft]
            ? NamespaceJournal.draft(prefix)
            : NamespaceJournal.open(backend, prefix);
        this.scheduleEndOfFrame =
            options.scheduleEndOfFrame ??
            ((cb) => {
                const timer = setTimeout(cb, 0);
                return () => clearTimeout(timer);
            });
    }

    /** 本命名空间及子空间等待刷盘的键数。 */
    get pendingCount(): number {
        let count = 0;
        for (const id of this.dirty.keys()) if (this.pending(id)) count++;
        for (const child of this.children.values()) count += child.pendingCount;
        return count;
    }

    private assertOpen(): void {
        forgeInvariant(!this.disposed && !this.closing, 'FORGE_STORAGE_DISPOSED', 'PersistStore is disposed');
    }

    /** 玩家已退出。停止接收业务读写，仍允许刷出清理阶段留下的进度。 */
    [revokePreferences](): void {
        if (this.closing) return;
        this.closing = true;
        for (const child of this.children.values()) child[revokePreferences]();
    }

    /** 打开隔离的子命名空间，例如按玩家或功能分组。 */
    in(namespace: string): PersistStore {
        this.assertOpen();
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

    private cached(key: PersistKey<unknown>) {
        const entry = this.cache.get(key.id);
        return entry &&
            entry.version === key.version &&
            entry.readMode === key.readMode &&
            entry.token === this.journal.cacheToken(key.id) &&
            entry.seq >= entry.token.flushed
            ? entry
            : undefined;
    }

    private remember(key: PersistKey<unknown>, value: unknown, seq: number): void {
        this.cache.set(key.id, {
            version: key.version,
            readMode: key.readMode,
            value,
            seq,
            token: this.journal.cacheToken(key.id),
        });
    }

    private stillPending(item: DirtyEntry): boolean {
        return item.token === this.journal.cacheToken(item.key.id) && item.seq > item.token.flushed;
    }

    private pending(id: string) {
        const item = this.dirty.get(id);
        if (!item || this.stillPending(item)) return item;
        // 其他句柄在本帧已经提交或删除该键。旧待写不能盖过更新的提交。
        this.dirty.delete(id);
        return undefined;
    }

    private current(key: PersistKey<unknown>) {
        this.journal.assertPreference(key.id);
        const pending = this.pending(key.id);
        if (!pending) return this.cached(key);
        forgeInvariant(pending.key.version === key.version, 'FORGE_STORAGE_INCOMPATIBLE', key.id);
        return pending;
    }

    /** 读取值与恢复状态，业务可区分缺失、损坏及版本过新。 */
    read<T>(key: PersistKey<T>): PersistReadResult<T> {
        this.assertOpen();
        this.journal.assertPreference(key.id);
        const pending = this.pending(key.id);
        if (pending) {
            if (pending.key.version !== key.version) return Object.freeze({ status: 'incompatible' });
            return Object.freeze({
                status: 'loaded',
                value: pending.value as T,
                seq: pending.seq,
            });
        }
        const result = readDualSlot(this.reader, this.prefix, key);
        if (hasReadValue(result)) {
            this.remember(key, result.value, result.seq);
        } else this.cache.delete(key.id);
        return result;
    }

    /** 便捷取值，普通键损坏时回退默认值，版本过新时抛错。 */
    get<T>(key: PersistKey<T>): T {
        this.assertOpen();
        const cached = this.current(key);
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
            this.remember(key, fallback, 0);
            return fallback;
        }
        return res.value;
    }

    /** 立即更新内存，安排帧末刷盘。同一键可多次修改。 */
    set<T>(key: PersistKey<T>, value: T): void {
        this.assertOpen();
        forgeInvariant(key.validate(value), 'FORGE_STORAGE_INVALID', `Invalid value for PersistKey "${key.id}"`);
        const existingSeq = this.current(key)?.seq ?? this.resolveDiskSeq(key);
        const token = this.journal.cacheToken(key.id);
        token.issued = Math.max(existingSeq, token.issued) + 1;
        this.dirty.set(key.id, {
            key: key as PersistKey<unknown>,
            value,
            seq: token.issued,
            token,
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

    /** 同步刷盘并返回逐键报告，传 false 只处理当前命名空间。 */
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
                if (!this.stillPending(item)) continue;
                this.journal.replay(this.backend);
                writeDualSlot(this.backend, this.prefix, item.key, item.value, item.seq);
                // 只淘汰本次及以前的写入。其他句柄可能已经排了下一次帧末更新。
                if (item.seq === item.token.issued) this.journal.invalidate(item.key.id);
                else item.token.flushed = item.seq;
                this.remember(item.key, item.value, item.seq);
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

    /** 移除该键的主槽、备份与本地待写值。 */
    remove<T>(key: PersistKey<T>): void {
        this.assertOpen();
        this.journal.assertPreference(key.id);
        this.journal.replay(this.backend);
        const paths = slotPaths(this.prefix, key.id);
        this.backend.removeItem(paths.backup);
        this.backend.removeItem(paths.primary);
        this.dirty.delete(key.id);
        this.cache.delete(key.id);
        this.journal.invalidate(key.id);
    }

    /** 先刷出当前命名空间及子空间的待写入数据，成功后释放。失败会抛出首个错误，可解决原因后重试。 */
    dispose(): void {
        if (this.disposed) return;
        const [failure] = this.flush().failures;
        if (failure) throw failure.error;
        this[releaseStore]();
    }

    [releaseStore](): void {
        for (const child of this.children.values()) child[releaseStore]();
        this.parent?.children.delete(this.prefix);
        this.parent = undefined;
        this.cache.clear();
        this.dirty.clear();
        if (!this.options[transactionDraft]) this.journal.release(this.backend);
        this.disposed = true;
    }
}

/** set 会立即刷出修改，适合需要同步落盘的普通键。读取及主备恢复行为与 PersistStore 一致。 */
export class ImmediatePersistStore implements PersistStoreContract {
    private store: PersistStore;

    /** 按顺序传入命名空间前缀和同步后端。 */
    constructor(
        /** 此实例使用的存档命名空间前缀。 */
        readonly prefix: string,
        /** 立即写入所使用的同步存储后端。 */
        readonly backend: StorageBackend,
    ) {
        this.store = new PersistStore(prefix, backend, { scheduleEndOfFrame: () => {} });
    }

    /** 此实例目前等待写出的键数。正常的 set 调用返回时已完成刷盘。 */
    get pendingCount(): number {
        return this.store.pendingCount;
    }

    /** 创建使用子前缀的独立即时存储句柄，使用方负责管理该句柄。 */
    in(namespace: string): PersistStoreContract {
        forgeInvariant(
            typeof namespace === 'string' && namespace.length > 0 && namespace.length <= 128,
            'FORGE_STORAGE_NAMESPACE_INVALID',
            'Namespace must be 1..128 characters',
        );
        return new ImmediatePersistStore(`${this.prefix}@ns/${encodeURIComponent(namespace)}/`, this.backend);
    }

    /** 读取值与恢复状态，业务可区分缺失、损坏及版本过新。 */
    read<T>(key: PersistKey<T>) {
        return this.store.read(key);
    }

    /** 便捷取值，普通键损坏时回退默认值，版本过新时抛错。 */
    get<T>(key: PersistKey<T>): T {
        return this.store.get(key);
    }

    /** 同步写入并立即刷盘。磁盘写入失败会抛出首个错误，下一次读取以持久存档为准。 */
    set<T>(key: PersistKey<T>, value: T): void {
        this.store.set(key, value);
        const report = this.store.flush();
        if (report.failures.length > 0) {
            const previous = this.store;
            this.store = new PersistStore(this.prefix, this.backend, { scheduleEndOfFrame: () => {} });
            previous[releaseStore]();
            throw report.failures[0].error;
        }
    }

    /** 刷出此句柄底层剩余的改动并返回逐键报告，通常 set 已在返回前完成写入。 */
    flush(includeDescendants = true): PersistFlushReport {
        return this.store.flush(includeDescendants);
    }

    /** 移除该键的主槽、备份与本地待写值。 */
    remove<T>(key: PersistKey<T>): void {
        this.store.remove(key);
    }

    /** 释放同步存储实例。 */
    dispose(): void {
        this.store.dispose();
    }
}
