import type { PersistKey, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';
import { computeChecksum, decodeEnvelope, encodeEnvelope, type EnvelopeV1 } from './storage-envelope';

type WalEntries = readonly (readonly [string, string | null])[];

/** The durable commit visible to all preference and ledger handles for one physical namespace. */
export class NamespaceJournal {
    private static readonly namespaces = new WeakMap<object, Map<string, NamespaceJournal>>();
    private writes?: ReadonlyMap<string, string | null>;
    private readonly key: PersistKey<WalEntries>;
    private readonly cacheTokens = new Map<string, object>();

    cacheToken(id: string): object {
        let token = this.cacheTokens.get(id);
        if (!token) this.cacheTokens.set(id, (token = {}));
        return token;
    }

    invalidate(id: string): void {
        this.cacheTokens.delete(id);
    }

    private publish(writes: ReadonlyMap<string, string | null>): void {
        this.writes = writes;
        for (const slot of writes.keys()) this.invalidateSlot(slot);
    }

    invalidateSlot(slot: string): void {
        const path = slot.slice(this.prefix.length);
        this.invalidate(path.startsWith('@backup/') ? decodeURIComponent(path.slice(8)) : path);
    }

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
            version: 1,
            defaultValue: () => [],
            validate: (entries): entries is WalEntries =>
                Array.isArray(entries) &&
                entries.every(
                    (entry) =>
                        Array.isArray(entry) &&
                        entry.length === 2 &&
                        typeof entry[0] === 'string' &&
                        this.ownsSlot(entry[0]) &&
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
            for (const [, raw] of value) if (raw !== null) this.validateSlot(raw);
            this.publish(new Map(value));
        } catch (error) {
            if (error instanceof ForgeError && error.code === 'FORGE_STORAGE_INCOMPATIBLE') throw error;
            disk.removeItem(this.prefix + '@wal');
            this.writes = undefined;
        }
    }

    ownsSlot(key: string): boolean {
        if (!key.startsWith(this.prefix)) return false;
        const path = key.slice(this.prefix.length);
        const id = path.startsWith('@backup/') ? decodeURIComponent(path.slice(8)) : path;
        return id.length > 0 && !id.startsWith('@');
    }

    validateSlot(raw: string): void {
        const env: Partial<EnvelopeV1> | null = JSON.parse(raw);
        forgeInvariant(
            env?.format === 'forge-save-v1' &&
                Number.isSafeInteger(env.version) &&
                env.version! > 0 &&
                Number.isSafeInteger(env.seq) &&
                env.seq! >= 0 &&
                typeof env.payload === 'string' &&
                env.checksum === computeChecksum(`${env.version}:${env.seq}:${env.payload}`),
            'FORGE_STORAGE_CORRUPT',
            'Invalid dual-slot transaction target',
        );
    }

    contains(key: string): boolean {
        return this.writes?.has(key) ?? false;
    }

    getItem(disk: StorageBackend, key: string): string | null {
        return this.writes?.has(key) ? this.writes.get(key)! : disk.getItem(key);
    }

    commit(disk: StorageBackend, writes: ReadonlyMap<string, string | null>): void {
        const encoded = encodeEnvelope(this.key, Array.from(writes), 1);
        try {
            disk.setItem(this.prefix + '@wal', encoded);
        } catch (cause) {
            throw new ForgeError('FORGE_STORAGE_WRITE_FAILED', 'Failed to write transaction journal', { cause });
        }
        this.publish(writes);
    }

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
