import type { PersistKey, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors.ts';
import { decodeEnvelope, encodeEnvelope, parseEnvelope, slotPaths } from './storage-envelope.ts';
import { NamespaceJournal } from './storage-journal.ts';
import { TransactionalPersistStore } from './storage.ts';

type Reader = Pick<StorageBackend, 'getItem'>;

/** 一个命名空间的原始物理快照，可能含私人数据、支付凭据和损坏的槽位，禁止自动上报。 */
export interface SaveSnapshot {
    readonly format: 'forge-snapshot-v1';
    readonly prefix: string;
    /** 完整物理键与未经改写的字符串，包含当前日志，排除其他玩家的子命名空间。 */
    readonly entries: readonly (readonly [key: string, raw: string])[];
}

/** 无业务值、键名、账号和票据的诊断摘要。仅检查物理完整性，不推断订单是否到账。 */
export interface SaveInspection {
    /** 检测到完整 WAL 时，按日志覆盖后的逻辑快照统计。不可读的 WAL 仅报告下层物理槽的状况。 */
    readonly journal: 'absent' | 'pending' | 'corrupted' | 'incompatible';
    readonly physicalSlots: number;
    readonly records: number;
    readonly damagedSlots: number;
    readonly missingReplicas: number;
    /** 主备序号不同的键数。普通偏好保留上一版时属正常现象。 */
    readonly differentSequences: number;
    /** 主备序号相同、原文不同的键数。 */
    readonly conflicts: number;
}

/** 在独占写入权下按宿主提供的完整物理键清单读取，绝不主动刷盘。子命名空间须分别请求。 */
function collect(disk: Reader, prefix: string, physicalKeys: Iterable<string>) {
    forgeInvariant(
        !(disk instanceof TransactionalPersistStore),
        'FORGE_STORAGE_BACKEND_INVALID',
        'Pass storage.disk to capture physical bytes without a transaction overlay',
    );
    const [root, ...children] = prefix.split('@ns/');
    forgeInvariant(
        root.length > 1 &&
            (root.endsWith(':') || root.endsWith('/')) &&
            children.every((part) => part.length > 1 && part.indexOf('/') === part.length - 1),
        'FORGE_STORAGE_PREFIX',
        'Expected a delimited save namespace',
    );
    const wal = prefix + '@wal';
    const before = disk.getItem(wal);
    const slots = new Map<string, string>();
    for (const key of physicalKeys) {
        if (!key.startsWith(prefix) || key === wal || slots.has(key)) continue;
        const local = key.slice(prefix.length);
        if (!local || local.startsWith('@ns/')) continue;
        const raw = disk.getItem(key);
        forgeInvariant(raw !== null, 'FORGE_STORAGE_SNAPSHOT_CHANGED', 'Slot disappeared during snapshot');
        slots.set(key, raw);
    }
    forgeInvariant(disk.getItem(wal) === before, 'FORGE_STORAGE_SNAPSHOT_CHANGED', 'Journal changed during snapshot');
    if (before !== null) slots.set(wal, before);
    return slots;
}

/** 仅按显式请求导出当前命名空间的原始快照。请传入物理后端，不要传入事务草稿。 */
export function exportSave(disk: Reader, prefix: string, physicalKeys: Iterable<string>): SaveSnapshot {
    const entries = Array.from(collect(disk, prefix, physicalKeys), (pair) => Object.freeze(pair));
    return Object.freeze({ format: 'forge-snapshot-v1', prefix, entries: Object.freeze(entries) });
}

function copySequence(raw: string) {
    try {
        const envelope = parseEnvelope(raw, 'slot');
        JSON.parse(envelope.payload);
        return envelope.seq;
    } catch {
        return undefined;
    }
}

/** 在不打开账本、不回放到底层的条件下检查存档副本。必须传入同一时点的完整物理键列表。 */
export function inspectSave(disk: Reader, prefix: string, physicalKeys: Iterable<string>): SaveInspection {
    const slots = collect(disk, prefix, physicalKeys);
    const physicalSlots = slots.size;
    const raw = slots.get(prefix + '@wal');
    let journal: SaveInspection['journal'] = 'absent';
    if (raw !== undefined) {
        slots.delete(prefix + '@wal');
        try {
            const writes = NamespaceJournal.inspectLog(prefix, raw);
            for (const [key, value] of writes) {
                if (value === null) slots.delete(key);
                else slots.set(key, value);
            }
            journal = 'pending';
        } catch (error) {
            journal =
                error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE'
                    ? 'incompatible'
                    : 'corrupted';
        }
    }

    const ids = new Set<string>();
    let damagedSlots = 0,
        missingReplicas = 0,
        differentSequences = 0,
        conflicts = 0;
    for (const slot of slots.keys()) {
        const local = slot.slice(prefix.length);
        const backup = local.startsWith('@backup/');
        try {
            const id = backup ? decodeURIComponent(local.slice(8)) : local;
            const paths = slotPaths(prefix, id);
            if (backup && paths.backup !== slot) damagedSlots++;
            else ids.add(id);
        } catch {
            damagedSlots++;
        }
    }
    for (const id of ids) {
        const paths = slotPaths(prefix, id);
        const a = slots.get(paths.primary);
        const b = slots.get(paths.backup);
        const sa = a === undefined ? undefined : copySequence(a);
        const sb = b === undefined ? undefined : b === a ? sa : copySequence(b);
        if (a !== undefined && sa === undefined) damagedSlots++;
        if (b !== undefined && sb === undefined) damagedSlots++;
        if (a === undefined || b === undefined) missingReplicas++;
        if (sa === undefined || sb === undefined) continue;
        if (sa !== sb) differentSequences++;
        else if (a !== b) conflicts++;
    }
    return Object.freeze({
        journal,
        physicalSlots,
        records: ids.size,
        damagedSlots,
        missingReplicas,
        differentSequences,
        conflicts,
    });
}

/**
 * 纯内存演练版本升级。两次从同一份 JSON 样本独立迁移，结果必须一致且可用当前版本重新读取。
 * 返回重读后的业务值，测试还应断言业务不变量，例如余额和任务进度。不会修改调用方的样本。
 */
export function verifySaveMigration<T>(key: PersistKey<T>, sample: { version: number; value: unknown }): T {
    const source: PersistKey<unknown> = {
        id: key.id,
        version: sample.version,
        validate: (_v): _v is unknown => true,
        defaultValue: () => sample.value,
    };
    const raw = encodeEnvelope(source, sample.value, 1);
    const upgrade = () => encodeEnvelope(key, decodeEnvelope(key, raw).value, 1);
    const first = upgrade();
    forgeInvariant(first === upgrade(), 'FORGE_STORAGE_MIGRATION_UNSTABLE', 'Migration returned inconsistent JSON');
    return decodeEnvelope(key, first).value;
}
