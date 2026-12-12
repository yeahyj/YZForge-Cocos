import type { PersistKey, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';
import {
    assertBusinessKey,
    decodeEnvelope,
    encodeEnvelope,
    isReceiptArchiveId,
    parseEnvelope,
    slotPaths,
} from './storage-envelope';

/** 写前日志的一批物理槽位变更。值为 null 表示删除该键。 */
type WalEntries = readonly (readonly [string, string | null])[];

/** 同一键的所有普通句柄按 set 的先后分配序号。事务、删除或账本接管会整体替换标记。 */
export interface PreferenceRevision {
    issued: number;
    flushed: number;
}

/** 在同一物理后端和命名空间共享写前日志，确保事务提交后各持有者都读到已提交值。 */
export class NamespaceJournal {
    private static readonly namespaces = new WeakMap<object, Map<string, NamespaceJournal>>();
    private writes?: ReadonlyMap<string, string | null>;
    private readonly key: PersistKey<WalEntries>;
    private readonly cacheTokens = new Map<string, PreferenceRevision>();
    private readonly ledgerIds = new Set<string>();

    /** 同一存储身份下的所有普通句柄都应避开已打开的账本和收据归档。 */
    assertPreference(id: string): void {
        assertBusinessKey(id);
        forgeInvariant(!this.ledgerIds.has(id), 'FORGE_STORAGE_KEY_INVALID', id);
    }

    /** 账本接管其物理键时，早于打开账本的普通待写值同时过期。 */
    reserveLedger(id: string): void {
        this.ledgerIds.add(id);
        this.invalidate(id);
    }

    /** 裸双槽工具不创建会话，也不能覆盖当前会话已接管的账本。 */
    static assertSnapshotKey(disk: StorageBackend, prefix: string, id: string): void {
        const active = this.namespaces.get(disk.storageIdentity ?? disk)?.get(prefix);
        if (active) active.assertPreference(id);
        else assertBusinessKey(id);
    }

    /** 返回指定业务键的缓存标记，用于识别读缓存是否过期。 */
    cacheToken(id: string): PreferenceRevision {
        let token = this.cacheTokens.get(id);
        if (!token) this.cacheTokens.set(id, (token = { issued: 0, flushed: 0 }));
        return token;
    }

    /** 使指定键的读缓存失效。 */
    invalidate(id: string): void {
        this.cacheTokens.delete(id);
    }

    private publish(writes: ReadonlyMap<string, string | null>): void {
        this.writes = writes;
        for (const slot of writes.keys()) this.invalidateSlot(slot);
    }

    /** 按主槽或备份槽的物理路径使对应业务键失效。 */
    invalidateSlot(slot: string): void {
        const path = slot.slice(this.prefix.length);
        this.invalidate(path.startsWith('@backup/') ? decodeURIComponent(path.slice(8)) : path);
    }

    /** 按存储身份与前缀复用日志，可要求从磁盘刷新。 */
    static open(disk: StorageBackend, prefix: string, refresh = false): NamespaceJournal {
        const identity = disk.storageIdentity ?? disk;
        let journals = this.namespaces.get(identity);
        if (!journals) this.namespaces.set(identity, (journals = new Map()));
        const existing = journals.get(prefix);
        if (existing) {
            if (refresh) existing.restore(disk);
            return existing;
        }
        const journal = new NamespaceJournal(prefix, disk);
        journals.set(prefix, journal);
        return journal;
    }

    private constructor(
        private readonly prefix: string,
        disk: StorageBackend,
    ) {
        this.key = {
            id: 'transaction',
            version: 2,
            defaultValue: () => [],
            validate: (entries): entries is WalEntries =>
                Array.isArray(entries) &&
                entries.every(
                    (entry) =>
                        Array.isArray(entry) &&
                        entry.length === 2 &&
                        typeof entry[0] === 'string' &&
                        this.ownsSlot(entry[0], true) &&
                        (entry[1] === null || typeof entry[1] === 'string'),
                ),
        };
        this.restore(disk);
    }

    private restore(disk: StorageBackend): void {
        const saved = disk.getItem(this.prefix + '@wal');
        if (saved === null) {
            this.writes = undefined;
            return;
        }
        try {
            const { value } = decodeEnvelope(this.key, saved);
            for (const [slot, raw] of value) {
                if (raw !== null) JSON.parse(parseEnvelope(raw, slot).payload);
            }
            const writes = new Map(value);
            this.mirror(writes);
            this.publish(writes);
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') throw error;
            // 重放可能只写完了余额或收据之一。保留现场并拒绝打开，避免在半笔交易上继续发奖。
            throw new ForgeError('FORGE_STORAGE_CORRUPT', `Cannot recover journal "${this.prefix}@wal"`, { error });
        }
    }

    /** 判断物理路径是否为该命名空间内允许提交的业务槽位。 */
    ownsSlot(key: string, allowLedger = false): boolean {
        if (!key.startsWith(this.prefix)) return false;
        const path = key.slice(this.prefix.length);
        const id = path.startsWith('@backup/') ? decodeURIComponent(path.slice(8)) : path;
        return (
            id.length > 0 &&
            !id.startsWith('@') &&
            (allowLedger || (!isReceiptArchiveId(id) && !this.ledgerIds.has(id)))
        );
    }

    /** 同一次交易的余额和收据必须各有两份最新副本。日志只存一次主槽，冷启动也按此规则重建。 */
    private mirror(writes: Map<string, string | null>): void {
        for (const [slot, value] of writes) {
            const id = slot.slice(this.prefix.length);
            if (!id.startsWith('@')) writes.set(slotPaths(this.prefix, id).backup, value);
        }
    }

    /** 判断当前已提交日志是否覆盖这个物理键。 */
    contains(key: string): boolean {
        return this.writes?.has(key) ?? false;
    }

    /** 优先从已提交日志读取，未覆盖时查询磁盘。 */
    getItem(disk: StorageBackend, key: string): string | null {
        return this.writes?.has(key) ? this.writes.get(key)! : disk.getItem(key);
    }

    /** 将整批变更持久化到日志，再向同一命名空间中的读取者发布。 */
    commit(disk: StorageBackend, writes: Map<string, string | null>): void {
        const entries: [string, string | null][] = [];
        for (const [slot, value] of writes) {
            const id = slot.slice(this.prefix.length);
            if (id.startsWith('@backup/') && writes.has(this.prefix + decodeURIComponent(id.slice(8)))) continue;
            entries.push([slot, value]);
        }
        this.mirror(writes);
        const encoded = encodeEnvelope(this.key, entries, 1);
        try {
            disk.setItem(this.prefix + '@wal', encoded);
        } catch (cause) {
            throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', 'Failed to write transaction journal', { cause });
        }
        this.publish(writes);
    }

    /** 把日志中的值写回各物理槽位，全部成功后清除日志。 */
    replay(disk: StorageBackend): void {
        if (!this.writes) return;
        for (const [key, value] of this.writes) {
            if (value === null) disk.removeItem(key);
            else disk.setItem(key, value);
        }
        disk.removeItem(this.prefix + '@wal');
        this.writes = undefined;
    }
}
