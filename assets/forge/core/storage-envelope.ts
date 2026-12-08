import type { PersistKey, PersistReadResult, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';

export interface MiniGameStorageApi {
    getStorageSync(key: string): unknown;
    getStorageInfoSync(): { keys: string[] };
    setStorageSync(key: string, value: string): void;
    removeStorageSync(key: string): void;
}

/**
 * Adapts WeChat/Douyin mini-game synchronous storage without mistaking a corrupted empty string `""`
 * for a brand-new player (Douyin returns `""` for missing keys, so `getStorageInfoSync().keys` is checked).
 */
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

/** Deterministic 32-bit FNV-1a hex checksum for save envelope & receipt payload verification. */
export function computeChecksum(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface EnvelopeV1 {
    readonly format: 'forge-save-v1';
    readonly version: number;
    readonly seq: number;
    readonly checksum: string;
    readonly payload: string;
}

export function encodeEnvelope<T>(key: PersistKey<T>, value: T, seq: number): string {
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

export function decodeEnvelope<T>(key: PersistKey<T>, raw: string): { value: T; seq: number; migrated: boolean } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new ForgeError('FORGE_STORAGE_CORRUPT', `Corrupt JSON in "${key.id}"`, { error });
    }
    forgeInvariant(
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
        'FORGE_STORAGE_CORRUPT',
        `Malformed envelope in "${key.id}"`,
    );
    const env = parsed as Partial<EnvelopeV1>;
    forgeInvariant(env.format === 'forge-save-v1', 'FORGE_STORAGE_CORRUPT', `Unknown envelope format in "${key.id}"`);
    forgeInvariant(
        typeof env.version === 'number' && Number.isSafeInteger(env.version) && env.version > 0,
        'FORGE_STORAGE_CORRUPT',
        `Invalid envelope version in "${key.id}"`,
    );
    forgeInvariant(
        typeof env.seq === 'number' && Number.isSafeInteger(env.seq) && env.seq >= 0,
        'FORGE_STORAGE_CORRUPT',
        `Invalid envelope sequence in "${key.id}"`,
    );
    forgeInvariant(
        typeof env.payload === 'string' && typeof env.checksum === 'string',
        'FORGE_STORAGE_CORRUPT',
        `Missing payload or checksum in "${key.id}"`,
    );
    const expectedChecksum = computeChecksum(`${env.version}:${env.seq}:${env.payload}`);
    forgeInvariant(
        env.checksum === expectedChecksum,
        'FORGE_STORAGE_CHECKSUM_MISMATCH',
        `Checksum mismatch in "${key.id}"`,
    );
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

export function hasReadValue<T>(res: PersistReadResult<T>): res is {
    readonly status: 'loaded' | 'migrated' | 'recovered' | 'defaulted';
    readonly value: T;
    readonly seq: number;
} {
    return res.status !== 'corrupted' && res.status !== 'incompatible';
}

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

export function readDualSlot<T>(
    backend: Pick<StorageBackend, 'getItem'>,
    prefix: string,
    key: PersistKey<T>,
): PersistReadResult<T> {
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

    const fallback = key.defaultValue();
    forgeInvariant(key.validate(fallback), 'FORGE_STORAGE_INVALID', `defaultValue() invalid for "${key.id}"`);
    return Object.freeze({
        status: 'defaulted',
        value: fallback,
        seq: 0,
    });
}

export function writeDualSlot<T>(
    backend: StorageBackend,
    prefix: string,
    key: PersistKey<T>,
    value: T,
    nextSeq: number,
): void {
    const paths = slotPaths(prefix, key.id);
    const encoded = encodeEnvelope(key, value, nextSeq);

    // Protect against overwriting future-version saves and inspect existing valid snapshots
    const rawPrimary = backend.getItem(paths.primary);
    let validPreviousPrimary: string | null = null;
    if (rawPrimary !== null) {
        try {
            decodeEnvelope(key, rawPrimary);
            validPreviousPrimary = rawPrimary;
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
                throw error;
            }
        }
    }

    const rawBackup = backend.getItem(paths.backup);
    let validPreviousBackup: string | null = null;
    if (rawBackup !== null) {
        try {
            decodeEnvelope(key, rawBackup);
            validPreviousBackup = rawBackup;
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') {
                throw error;
            }
        }
    }

    let stagedInitialBackup = false;
    try {
        if (validPreviousPrimary !== null) {
            // Preserve previous valid primary in @backup/ BEFORE mutating primary;
            // if primary write subsequently fails, both slots still resolve to `validPreviousPrimary`!
            backend.setItem(paths.backup, validPreviousPrimary);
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
