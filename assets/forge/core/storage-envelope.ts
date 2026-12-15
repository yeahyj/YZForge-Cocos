import type { PersistKey, PersistReadResult, StorageBackend } from '../contracts';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from './errors.ts';
import { miniGameDisk } from './storage-minigame.ts';

/** 为字符串计算确定性的 32 位 FNV-1a 十六进制校验值，用来检测存档或收据数据变化。 */
export function computeChecksum(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 一份双槽存档的版本、序号、校验值与序列化内容。 */
export interface EnvelopeV2 {
    /** 标识当前存档封装格式。 */
    readonly format: 'forge-save-v2';
    /** 业务数据结构版本。 */
    readonly version: number;
    /** 此键的写入序号。 */
    readonly seq: number;
    /** 根据版本、序号和内容计算的校验值。 */
    readonly checksum: string;
    /** 业务值的 JSON 文本。 */
    readonly payload: string;
}

/** 验证业务值和 JSON 往返结果，连同版本、序号与校验信息编码为磁盘文本。 */
export function encodeEnvelope<T>(key: PersistKey<T>, value: T, seq: number): string {
    forgeInvariant(
        Number.isSafeInteger(key.version) && key.version > 0 && Number.isSafeInteger(seq) && seq >= 0,
        'FORGE_STORAGE_INVALID',
        `Invalid version or sequence for key "${key.id}"`,
    );
    forgeInvariant(key.validate(value), 'FORGE_STORAGE_INVALID', `Invalid value for key "${key.id}"`);
    const payload = JSON.stringify(value);
    forgeInvariant(typeof payload === 'string', 'FORGE_STORAGE_INVALID', `Unserializable value for key "${key.id}"`);
    // Verify JSON roundtrip preserves schema (catches NaN -> null, undefined stripping, custom toJSON)
    const roundtripped: unknown = JSON.parse(payload);
    forgeInvariant(
        key.validate(roundtripped),
        'FORGE_STORAGE_INVALID',
        `JSON roundtrip failed validation for key "${key.id}"`,
    );
    const checksum = computeChecksum(`${key.version}:${seq}:${payload}`);
    const env: EnvelopeV2 = {
        format: 'forge-save-v2',
        version: key.version,
        seq,
        checksum,
        payload,
    };
    return JSON.stringify(env);
}

/** 只解析并验证封装。日志重放无业务类型信息，仍须与普通存档共用同一条校验路径。 */
export function parseEnvelope(raw: string, id: string): EnvelopeV2 {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new ForgeError('FORGE_STORAGE_CORRUPT', `Corrupt JSON in "${id}"`, { error });
    }
    forgeInvariant(
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
        'FORGE_STORAGE_CORRUPT',
        `Malformed envelope in "${id}"`,
    );
    const env = parsed as Partial<EnvelopeV2>;
    forgeInvariant(env.format === 'forge-save-v2', 'FORGE_STORAGE_CORRUPT', `Unknown envelope format in "${id}"`);
    forgeInvariant(
        typeof env.version === 'number' && Number.isSafeInteger(env.version) && env.version > 0,
        'FORGE_STORAGE_CORRUPT',
        `Invalid envelope version in "${id}"`,
    );
    forgeInvariant(
        typeof env.seq === 'number' && Number.isSafeInteger(env.seq) && env.seq >= 0,
        'FORGE_STORAGE_CORRUPT',
        `Invalid envelope sequence in "${id}"`,
    );
    forgeInvariant(
        typeof env.payload === 'string' && typeof env.checksum === 'string',
        'FORGE_STORAGE_CORRUPT',
        `Missing payload or checksum in "${id}"`,
    );
    const expectedChecksum = computeChecksum(`${env.version}:${env.seq}:${env.payload}`);
    forgeInvariant(
        env.checksum === expectedChecksum,
        'FORGE_STORAGE_CHECKSUM_MISMATCH',
        `Checksum mismatch in "${id}"`,
    );
    return env as EnvelopeV2;
}

/** 验证存档封装、版本和校验值，必要时执行迁移，返回业务值、序号及迁移标记。 */
export function decodeEnvelope<T>(key: PersistKey<T>, raw: string): { value: T; seq: number; migrated: boolean } {
    const env = parseEnvelope(raw, key.id);
    forgeInvariant(
        env.version <= key.version,
        'FORGE_STORAGE_INCOMPATIBLE',
        `Save "${key.id}" v${env.version} requires newer client (current v${key.version})`,
    );

    let data: unknown = JSON.parse(env.payload);
    const migrated = env.version < key.version;
    for (let v = env.version; v < key.version; v++) {
        const migrate = key.migrations?.[v];
        forgeInvariant(migrate, 'FORGE_STORAGE_MIGRATION_MISSING', `Missing migration ${key.id}: v${v} -> v${v + 1}`);
        assertSyncFunction(migrate, 'PersistKey.migrations');
        data = assertSyncValue(migrate(data), 'PersistKey.migrations');
    }
    forgeInvariant(key.validate(data), 'FORGE_STORAGE_INVALID', `Decoded data failed validation for "${key.id}"`);
    return { value: data, seq: env.seq, migrated };
}

/** 判断读档结果是否带可用的业务值，可作为 TypeScript 类型守卫。 */
export function hasReadValue<T>(res: PersistReadResult<T>): res is {
    readonly status: 'loaded' | 'migrated' | 'recovered' | 'defaulted';
    readonly value: T;
    readonly seq: number;
} {
    return res.status !== 'corrupted' && res.status !== 'incompatible';
}

/** 账本保留收据归档的键空间。 */
export function isReceiptArchiveId(id: string): boolean {
    return id.startsWith('receipt/');
}

/** 普通存档和账本本体不能占用收据归档的物理键。 */
export function assertBusinessKey(id: string): void {
    forgeInvariant(typeof id === 'string' && !isReceiptArchiveId(id), 'FORGE_STORAGE_KEY_INVALID', id);
}

/** 由命名空间前缀和业务键生成主槽及备份槽的物理路径。 */
export function slotPaths(prefix: string, keyId: string): { primary: string; backup: string } {
    forgeInvariant(
        typeof keyId === 'string' && keyId.length > 0 && !keyId.startsWith('@'),
        'FORGE_STORAGE_KEY_INVALID',
        `Invalid storage key id "${keyId}"`,
    );
    return {
        primary: `${prefix}${keyId}`,
        backup: `${prefix}@backup/${encodeURIComponent(keyId)}`,
    };
}

function readSlot<T>(key: PersistKey<T>, raw: string, backup: boolean): PersistReadResult<T> {
    try {
        const { migrated, value, seq } = decodeEnvelope(key, raw);
        return Object.freeze({ status: backup ? 'recovered' : migrated ? 'migrated' : 'loaded', value, seq });
    } catch (error) {
        if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
            return Object.freeze({ status: 'incompatible' });
        }
        return Object.freeze({ status: 'corrupted' });
    }
}

/** 普通键主槽有效即返回。经济数据比对主备，拒绝同序号不同内容或任一副本版本过新。 */
export function readStoredSlot<T>(
    backend: Pick<StorageBackend, 'getItem'>,
    prefix: string,
    key: PersistKey<T>,
    mode: 'primary' | 'newest' = 'primary',
): PersistReadResult<T> | undefined {
    const paths = slotPaths(prefix, key.id);
    const rawPrimary = backend.getItem(paths.primary);
    const primary = rawPrimary === null ? undefined : readSlot(key, rawPrimary, false);
    if (primary?.status === 'incompatible' || (mode === 'primary' && primary && hasReadValue(primary))) return primary;

    const rawBackup = backend.getItem(paths.backup);
    if (rawBackup === null || rawBackup === rawPrimary) return primary;
    const backup = readSlot(key, rawBackup, true);
    if (!primary || !hasReadValue(primary) || backup.status === 'incompatible') return backup;
    if (!hasReadValue(backup) || primary.seq > backup.seq) return primary;
    if (backup.seq > primary.seq) return backup;
    return Object.freeze({ status: 'corrupted' });
}

/** 读取一份带版本和校验的主备存档，只有两个槽都缺失时才采用默认值。 */
export function readDualSlot<T>(
    backend: Pick<StorageBackend, 'getItem'>,
    prefix: string,
    key: PersistKey<T>,
    mode: 'primary' | 'newest' = key.readMode ?? 'primary',
): PersistReadResult<T> {
    const stored = readStoredSlot(backend, prefix, key, mode);
    if (stored) return stored;
    const fallback = key.defaultValue();
    forgeInvariant(key.validate(fallback), 'FORGE_STORAGE_INVALID', `defaultValue() invalid for "${key.id}"`);
    return Object.freeze({
        status: 'defaulted',
        value: fallback,
        seq: 0,
    });
}

function validSlot<T>(key: PersistKey<T>, raw: string | null): string | null {
    if (raw === null) return null;
    try {
        decodeEnvelope(key, raw);
        return raw;
    } catch (error) {
        if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') throw error;
        return null;
    }
}

/** 按给定序号和键定义写入双槽存档，保留可用的上一份数据供恢复。 */
export function writeDualSlot<T>(
    backend: StorageBackend,
    prefix: string,
    key: PersistKey<T>,
    value: T,
    nextSeq: number,
): void {
    const paths = slotPaths(prefix, key.id);
    const encoded = encodeEnvelope(key, value, nextSeq);

    const rawPrimary = backend.getItem(paths.primary);
    const validPreviousPrimary = validSlot(key, rawPrimary);
    const rawBackup = backend.getItem(paths.backup);
    // 事务主备槽通常完全相同。仅对不同的数据做第二次解析，仍拒绝覆盖任何较高版本。
    const validPreviousBackup = rawBackup === rawPrimary ? validPreviousPrimary : validSlot(key, rawBackup);

    // 普通键没有 WAL。先核算备份和主槽同时占用的容量，预算不足时不触碰任何副本。
    const mini = miniGameDisk(backend);
    if (mini?.budgetBytes !== undefined) {
        const backup = validPreviousPrimary ?? validPreviousBackup ?? encoded;
        mini.checkBudget(paths.backup, backup, new Map([[paths.primary, encoded]]));
    }

    let stagedInitialBackup = false;
    let attemptedPrimary = false;
    try {
        if (validPreviousPrimary !== null) {
            if (rawBackup !== validPreviousPrimary) backend.setItem(paths.backup, validPreviousPrimary);
        } else if (validPreviousBackup === null) {
            // 宿主可能先改变磁盘，再以异常返回。调用前记录备份已进入写入阶段。
            stagedInitialBackup = true;
            backend.setItem(paths.backup, encoded);
        }
        attemptedPrimary = true;
        backend.setItem(paths.primary, encoded);
    } catch (error) {
        const rollbackErrors: unknown[] = [];
        if (attemptedPrimary) {
            try {
                if (backend.getItem(paths.primary) === encoded) {
                    if (rawPrimary === null) backend.removeItem(paths.primary);
                    else backend.setItem(paths.primary, rawPrimary);
                }
            } catch (failure) {
                rollbackErrors.push(failure);
            }
        }
        if (stagedInitialBackup) {
            try {
                if (rawBackup === null) backend.removeItem(paths.backup);
                else backend.setItem(paths.backup, rawBackup);
            } catch (failure) {
                rollbackErrors.push(failure);
            }
        }
        if (
            error instanceof ForgeError &&
            (error.code === 'FORGE_STORAGE_INCOMPATIBLE' || error.code === 'FORGE_STORAGE_BUDGET_EXCEEDED')
        ) {
            throw error;
        }
        throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', `Failed writing storage key "${key.id}"`, {
            keyId: key.id,
            error,
            rollbackErrors,
        });
    }
}
