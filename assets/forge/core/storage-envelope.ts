import type { PersistKey, PersistReadResult, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';

/** 对接微信、抖音等小游戏的同步键值存储接口。 */
export interface MiniGameStorageApi {
    /** 按原始键读取宿主存储值。 */
    getStorageSync(key: string): unknown;
    /** 列出宿主已有存储键，帮助区分缺键与空值。 */
    getStorageInfoSync(): { keys: string[] };
    /** 把字符串写入指定宿主键。 */
    setStorageSync(key: string, value: string): void;
    /** 删除指定宿主键。 */
    removeStorageSync(key: string): void;
}

/** 将小游戏的同步存储 API 适配成框架后端。读取会区分缺键与已经写入的空字符串。 */
export function createMiniGameStorageBackend(api: MiniGameStorageApi | undefined): StorageBackend {
    forgeInvariant(
        api !== undefined &&
            typeof api.getStorageSync === 'function' &&
            typeof api.getStorageInfoSync === 'function' &&
            typeof api.setStorageSync === 'function' &&
            typeof api.removeStorageSync === 'function',
        'FORGE_STORAGE_BACKEND_UNAVAILABLE',
        'Mini-game synchronous storage APIs are required',
    );
    return {
        storageIdentity: api,
        getItem(key: string): string | null {
            const value = api.getStorageSync(key);
            if (typeof value === 'string' && value.length > 0) {
                return value;
            }
            const keys = api.getStorageInfoSync()?.keys;
            forgeInvariant(Array.isArray(keys), 'FORGE_STORAGE_BACKEND_INVALID', 'Storage key list unavailable');
            if (!keys.includes(key)) {
                return null;
            }
            // Key exists with empty/corrupted value — return '' so dual-slot recovery falls back to @backup/!
            return '';
        },
        setItem(key: string, value: string): void {
            api.setStorageSync(key, value);
        },
        removeItem(key: string): void {
            api.removeStorageSync(key);
        },
    };
}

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
export interface EnvelopeV1 {
    /** 标识当前存档封装格式。 */
    readonly format: 'forge-save-v1';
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
    const env: EnvelopeV1 = {
        format: 'forge-save-v1',
        version: key.version,
        seq,
        checksum,
        payload,
    };
    return JSON.stringify(env);
}

/** 只解析并验证封装。日志重放无业务类型信息，仍须与普通存档共用同一条校验路径。 */
export function parseEnvelope(raw: string, id: string): EnvelopeV1 {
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
    const env = parsed as Partial<EnvelopeV1>;
    forgeInvariant(env.format === 'forge-save-v1', 'FORGE_STORAGE_CORRUPT', `Unknown envelope format in "${id}"`);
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
    return env as EnvelopeV1;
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
        data = migrate(data);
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

/** 账本保留当前归档和历史歧义查询的键空间。 */
export function isReceiptArchiveId(id: string): boolean {
    return id.startsWith('receipt/') || id.startsWith('receipt.');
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

/** 读取已有主备槽，缺键返回 undefined。供没有默认值的归档使用，避免预查后再读盘。 */
export function readStoredSlot<T>(
    backend: Pick<StorageBackend, 'getItem'>,
    prefix: string,
    key: PersistKey<T>,
): PersistReadResult<T> | undefined {
    const paths = slotPaths(prefix, key.id);
    const rawPrimary = backend.getItem(paths.primary);
    if (rawPrimary !== null) {
        try {
            const decoded = decodeEnvelope(key, rawPrimary);
            return Object.freeze({
                status: decoded.migrated ? 'migrated' : 'loaded',
                value: decoded.value,
                seq: decoded.seq,
            });
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
                return Object.freeze({ status: 'incompatible' });
            }
        }
    }

    const rawBackup = backend.getItem(paths.backup);
    if (rawBackup !== null) {
        try {
            const decoded = decodeEnvelope(key, rawBackup);
            return Object.freeze({
                status: 'recovered',
                value: decoded.value,
                seq: decoded.seq,
            });
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
                return Object.freeze({ status: 'incompatible' });
            }
        }
    }

    // Distinguish genuinely absent keys from existing corrupted data with no valid backup!
    if (rawPrimary !== null || rawBackup !== null) {
        return Object.freeze({ status: 'corrupted' });
    }
    return undefined;
}

/** 读取一份带版本和校验的主备存档，只有两个槽都缺失时才采用默认值。 */
export function readDualSlot<T>(
    backend: Pick<StorageBackend, 'getItem'>,
    prefix: string,
    key: PersistKey<T>,
): PersistReadResult<T> {
    const stored = readStoredSlot(backend, prefix, key);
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

    let stagedInitialBackup = false;
    try {
        if (validPreviousPrimary !== null) {
            // Preserve previous valid primary in @backup/ BEFORE mutating primary;
            // if primary write subsequently fails, both slots still resolve to `validPreviousPrimary`!
            if (rawBackup !== validPreviousPrimary) backend.setItem(paths.backup, validPreviousPrimary);
            backend.setItem(paths.primary, encoded);
        } else if (validPreviousBackup !== null) {
            // Primary was damaged while @backup/ held the last valid snapshot; keep @backup/ intact and write primary!
            backend.setItem(paths.primary, encoded);
        } else {
            // First commit ever (`rawPrimary === null && rawBackup === null`):
            // Stage @backup/ first and commit primary second; if primary fails, roll back @backup/
            // so restart never observes a half-committed value that threw in memory!
            backend.setItem(paths.backup, encoded);
            stagedInitialBackup = true;
            backend.setItem(paths.primary, encoded);
        }
    } catch (error) {
        if (stagedInitialBackup) {
            try {
                if (rawBackup === null) {
                    backend.removeItem(paths.backup);
                } else {
                    backend.setItem(paths.backup, rawBackup);
                }
            } catch {
                /* Best-effort rollback on catastrophic storage hardware fault. */
            }
        }
        if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
            throw error;
        }
        throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', `Failed writing storage key "${key.id}"`, {
            keyId: key.id,
            error,
        });
    }
}
