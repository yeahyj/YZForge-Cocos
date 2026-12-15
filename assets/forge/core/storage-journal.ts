import type { PersistKey, StorageBackend } from '../contracts';
import { miniGameDisk } from './storage-minigame.ts';
import { ForgeError, forgeInvariant } from './errors.ts';
import {
    assertBusinessKey,
    decodeEnvelope,
    encodeEnvelope,
    isReceiptArchiveId,
    parseEnvelope,
    slotPaths,
} from './storage-envelope.ts';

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
    private handles = 0;
    private writes?: ReadonlyMap<string, string | null>;
    private unverified = false;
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
        this.unverified = false;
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
        const journal = existing ?? new NamespaceJournal(prefix);
        if (!existing || refresh) journal.restore(disk);
        if (!existing) journals.set(prefix, journal);
        journal.handles++;
        return journal;
    }

    /** 最后一个句柄退出时移除缓存。持久日志始终留在物理后端，下一次打开时重新校验。 */
    release(disk: StorageBackend): void {
        if (--this.handles === 0) NamespaceJournal.namespaces.get(disk.storageIdentity ?? disk)?.delete(this.prefix);
    }

    /** 单次事务的偏好草稿只在内存分配序号。持久日志由事务协调器统一管理。 */
    static draft(prefix: string): NamespaceJournal {
        return new NamespaceJournal(prefix);
    }

    /** 只读检查物理日志。使用独立实例执行与启动完全相同的校验，不发布到活跃会话或写回磁盘。 */
    static inspectLog(prefix: string, raw: string): ReadonlyMap<string, string | null> {
        return new NamespaceJournal(prefix).decodeLog(raw);
    }

    private constructor(private readonly prefix: string) {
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
    }

    private restore(disk: StorageBackend): void {
        const saved = disk.getItem(this.prefix + '@wal');
        if (saved === null) {
            this.unverified = false;
            this.writes = undefined;
            return;
        }
        this.publish(this.decodeLog(saved));
    }

    private decodeLog(saved: string) {
        try {
            const { value } = decodeEnvelope(this.key, saved);
            for (const [slot, raw] of value) {
                if (raw !== null) JSON.parse(parseEnvelope(raw, slot).payload);
            }
            const writes = new Map(value);
            forgeInvariant(writes.size === value.length, 'FORGE_STORAGE_CORRUPT', 'Duplicate slot in journal');
            this.mirror(writes);
            return writes;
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
        let id = path;
        if (path.startsWith('@backup/')) {
            try {
                id = decodeURIComponent(path.slice(8));
                if (encodeURIComponent(id) !== path.slice(8)) return false;
            } catch {
                return false;
            }
        }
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

    /** 已提交的日志是否仍待回放。 */
    get pending(): boolean {
        return this.writes !== undefined || this.unverified;
    }

    /** 写入回执和回读同时失败。关闭旧会话时必须保留物理日志，交由新会话验证。 */
    get requiresReopen(): boolean {
        return this.unverified;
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
        const wal = this.prefix + '@wal';
        const mini = miniGameDisk(disk);
        mini?.checkBudget(wal, encoded, writes);
        try {
            if (mini) mini.writeCommitted(disk, wal, encoded);
            else disk.setItem(wal, encoded);
        } catch (cause) {
            // 宿主可能已写成但回执失败。只在完全匹配时发布，无法确认时禁止下一笔覆盖日志。
            this.unverified = true;
            let actual: string | null;
            try {
                actual = disk.getItem(wal);
            } catch (readError) {
                throw new ForgeError('FORGE_STORAGE_COMMIT_UNKNOWN', 'Cannot verify failed journal write', {
                    cause,
                    readError,
                });
            }
            if (actual === null) {
                this.unverified = false;
                throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', 'Failed to write transaction journal', { cause });
            }
            forgeInvariant(actual === encoded, 'FORGE_STORAGE_COMMIT_UNKNOWN', 'Unexpected journal contents', {
                cause,
            });
            console.error('[Forge] Journal write reported an error but the committed bytes match', cause);
        }
        this.publish(writes);
    }

    /** 把日志中的值写回各物理槽位，全部成功后清除日志。 */
    replay(disk: StorageBackend): void {
        if (this.unverified) {
            forgeInvariant(
                disk.getItem(this.prefix + '@wal') === null,
                'FORGE_STORAGE_COMMIT_UNKNOWN',
                'Reopen the save to recover an unconfirmed transaction',
            );
            this.unverified = false;
        }
        if (!this.writes) return;
        const mini = miniGameDisk(disk);
        for (const [key, value] of this.writes) {
            if (value === null) disk.removeItem(key);
            else if (mini) mini.writeCommitted(disk, key, value);
            else disk.setItem(key, value);
        }
        disk.removeItem(this.prefix + '@wal');
        this.writes = undefined;
    }
}
