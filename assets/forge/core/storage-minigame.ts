import type { StorageBackend } from '../contracts';
import { forgeInvariant } from './errors.ts';

/** 对接微信、抖音等小游戏的同步键值存储接口。 */
export interface MiniGameStorageApi {
    /** 按原始键读取宿主存储值。 */
    getStorageSync(key: string): unknown;
    /** 列出宿主已有存储键，帮助区分缺键与空值。 */
    getStorageInfoSync(): { keys: readonly string[] };
    /** 把字符串写入指定宿主键。 */
    setStorageSync(key: string, value: string): void;
    /** 删除指定宿主键。 */
    removeStorageSync(key: string): void;
}

/** 同一宿主共享的容量策略。 */
export interface MiniGameStorageOptions {
    /** 宿主全部键和值的 UTF-8 字节预算。首次检查需要读取已有值，未设时按需统计。 */
    readonly budgetBytes?: number;
}

/** 仅汇总键数与容量，不暴露订单、键名或业务值。 */
export interface MiniGameStorageDiagnostics {
    /** 该宿主已有的物理键数。 */
    readonly keyCount: number;
    /** 已枚举宿主键清单的次数，包含失效后重新建索引。 */
    readonly indexScans: number;
    /** UTF-8 键值字节数，非字符串外部值按 JSON 估算。 */
    readonly usedBytes: number;
    /** 可选的写入预算，包括事务日志暂存期间的峰值。 */
    readonly budgetBytes?: number;
}

/** 同一宿主所有存档共享的小游戏存储后端。 */
export interface MiniGameStorageBackend extends StorageBackend {
    /** 外部代码绕开此后端增删键或修改值后调用。下次需要时重建索引。 */
    invalidateIndex(): void;
    /** 首次统计会读取现有键值，后续随写入增量维护。 */
    inspect(): MiniGameStorageDiagnostics;
}

// 部分小游戏没有 TextEncoder。按码点计数，未配对代理项按替代字符计三个字节。
function byteLength(value: string): number {
    let count = 0;
    for (const char of value) {
        const code = char.codePointAt(0)!;
        count += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    }
    return count;
}

function entryBytes(key: string, value: unknown): number {
    return byteLength(key) + byteLength(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));
}

class MiniGameDisk implements MiniGameStorageBackend {
    private keys?: Set<string>;
    private sizes?: Map<string, number>;
    private usedBytes = 0;
    private indexScans = 0;
    private forwarding?: { key: string; value: string };

    constructor(
        readonly storageIdentity: MiniGameStorageApi,
        readonly budgetBytes?: number,
    ) {}

    invalidateIndex(): void {
        this.keys = undefined;
        this.sizes = undefined;
    }

    private index(): Set<string> {
        if (this.keys) return this.keys;
        this.indexScans++;
        const keys = this.storageIdentity.getStorageInfoSync()?.keys;
        forgeInvariant(
            Array.isArray(keys) && keys.every((key) => typeof key === 'string'),
            'FORGE_STORAGE_BACKEND_INVALID',
            'Storage key list unavailable',
        );
        return (this.keys = new Set(keys));
    }

    private measure(): Map<string, number> {
        if (this.sizes) return this.sizes;
        const sizes = new Map<string, number>();
        let total = 0;
        for (const key of this.index()) {
            const bytes = entryBytes(key, this.storageIdentity.getStorageSync(key));
            sizes.set(key, bytes);
            total += bytes;
        }
        this.usedBytes = total;
        return (this.sizes = sizes);
    }

    inspect(): MiniGameStorageDiagnostics {
        const keyCount = this.measure().size;
        return Object.freeze({
            keyCount,
            usedBytes: this.usedBytes,
            budgetBytes: this.budgetBytes,
            indexScans: this.indexScans,
        });
    }

    getItem(key: string): string | null {
        // 一个新订单可能同时探测归档段和独立收据的主备槽。索引已确认缺失时无需再跨桥。
        if (this.keys && !this.keys.has(key)) return null;
        const value = this.storageIdentity.getStorageSync(key);
        if (typeof value === 'string' && value.length > 0) return value;
        // 缺键与存入空串在宿主上可能完全相同。已有键的空值或异常类型必须走损坏恢复。
        return this.index().has(key) ? '' : null;
    }

    checkBudget(key: string, value: string, writes?: ReadonlyMap<string, string | null>): void {
        if (this.budgetBytes === undefined) return;
        const sizes = this.measure();
        let peak = this.usedBytes + entryBytes(key, value) - (sizes.get(key) ?? 0);
        // 重启时重放顺序可能与首次不同，预留所有增长量，不能依赖先删后写。
        if (writes) {
            for (const [slot, raw] of writes) {
                if (raw !== null) peak += Math.max(0, entryBytes(slot, raw) - (sizes.get(slot) ?? 0));
            }
        }
        forgeInvariant(
            peak <= this.budgetBytes || peak <= this.usedBytes,
            'FORGE_STORAGE_BUDGET_EXCEEDED',
            'Mini-game storage budget exceeded',
            { peakBytes: peak, usedBytes: this.usedBytes, budgetBytes: this.budgetBytes },
        );
    }

    setItem(key: string, value: string): void {
        if (this.forwarding) {
            forgeInvariant(
                this.forwarding.key === key && this.forwarding.value === value,
                'FORGE_STORAGE_BACKEND_INVALID',
                'Wrappers sharing a mini-game storage identity must forward the original key and value',
            );
            this.forwarding = undefined;
        } else this.checkBudget(key, value);
        this.write(key, value);
    }

    // 已预检的 WAL 和已提交的回放只豁免本次原样转发的写入，重启后预算调低也能完成回放。
    writeCommitted(backend: StorageBackend, key: string, value: string): void {
        if (backend === this) return this.write(key, value);
        const previous = this.forwarding;
        this.forwarding = { key, value };
        try {
            backend.setItem(key, value);
        } finally {
            this.forwarding = previous;
        }
    }

    private write(key: string, value: string): void {
        try {
            this.storageIdentity.setStorageSync(key, value);
        } catch (error) {
            this.invalidateIndex();
            throw error;
        }
        this.keys?.add(key);
        if (this.sizes) {
            const bytes = entryBytes(key, value);
            this.usedBytes += bytes - (this.sizes.get(key) ?? 0);
            this.sizes.set(key, bytes);
        }
    }

    removeItem(key: string): void {
        try {
            this.storageIdentity.removeStorageSync(key);
        } catch (error) {
            this.invalidateIndex();
            throw error;
        }
        this.keys?.delete(key);
        if (this.sizes) {
            this.usedBytes -= this.sizes.get(key) ?? 0;
            this.sizes.delete(key);
        }
    }
}

const disks = new WeakMap<object, MiniGameDisk>();

/** 将小游戏同步存储适配成框架后端。所有使用同一宿主对象的调用共享索引与预算。 */
export function createMiniGameStorageBackend(
    api: MiniGameStorageApi | undefined,
    { budgetBytes }: MiniGameStorageOptions = {},
): MiniGameStorageBackend {
    forgeInvariant(
        api != null &&
            typeof api.getStorageSync === 'function' &&
            typeof api.getStorageInfoSync === 'function' &&
            typeof api.setStorageSync === 'function' &&
            typeof api.removeStorageSync === 'function',
        'FORGE_STORAGE_BACKEND_UNAVAILABLE',
        'Mini-game synchronous storage APIs are required',
    );
    const existing = disks.get(api);
    forgeInvariant(
        budgetBytes === undefined ||
            (Number.isSafeInteger(budgetBytes) &&
                budgetBytes > 0 &&
                (!existing || budgetBytes === existing.budgetBytes)),
        'FORGE_STORAGE_BUDGET_INVALID',
        'Use one positive byte budget for the same mini-game storage host',
    );
    if (existing) return existing;
    const disk = new MiniGameDisk(api, budgetBytes);
    disks.set(api, disk);
    return disk;
}

/** 内部日志可预检小游戏预算，已生效的事务可直接回放。 */
export function miniGameDisk(disk: StorageBackend): MiniGameDisk | undefined {
    const identity = disk.storageIdentity;
    return identity && disks.get(identity);
}
