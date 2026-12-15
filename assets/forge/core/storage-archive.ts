import type { PersistKey, ReceiptRecord, StorageBackend } from '../contracts';
import { ForgeError } from './errors.ts';
import { hasReadValue, readStoredSlot, slotPaths, writeDualSlot } from './storage-envelope.ts';

// 只有连续且全部已提交的 16 单才合段。以订单号直接定位，随机单号、取消单及未满段保留独立槽。
const WIDTH = 16;
// 连续增长不增加区间数。大量离散前缀最多占用这一数量的账本索引，超出的订单仍可单条归档。
const MAX_RANGES = 128;
type SegmentRange = readonly [prefix: string, first: number, last: number];
/** 同一前缀相邻段合并成一个区间。随余额提交，即使整段主备都丢失也不能把它判成未下单。 */
export type ArchiveIndex = readonly SegmentRange[];
type Archived = readonly [
    orderId: string,
    seq: number,
    channel: string,
    productId: string,
    createdAtMs: number,
    committedAtMs: number | null,
    checksum: string,
    payload?: unknown,
];

function pack(receipt: ReceiptRecord): Archived {
    const { orderId, seq, channel, productId, createdAtMs, committedAtMs, checksum, payload } = receipt;
    const row = [orderId, seq, channel, productId, createdAtMs, committedAtMs ?? null, checksum] as const;
    return payload === undefined ? row : [...row, payload];
}

function unpack(row: Archived): ReceiptRecord {
    const [orderId, seq, channel, productId, createdAtMs, committedAtMs, checksum, payload] = row;
    const base = { orderId, seq, channel, productId, createdAtMs, checksum, payload };
    return committedAtMs === null ? { ...base, status: 'cancelled' } : { ...base, status: 'committed', committedAtMs };
}

function validRow(value: unknown, id: string): value is Archived {
    return (
        Array.isArray(value) &&
        (value.length === 7 || value.length === 8) &&
        value[0] === id &&
        Number.isSafeInteger(value[1]) &&
        value[1] > 0 &&
        typeof value[2] === 'string' &&
        typeof value[3] === 'string' &&
        Number.isFinite(value[4]) &&
        (value[5] === null || Number.isFinite(value[5])) &&
        typeof value[6] === 'string'
    );
}

// 同一段中相同的渠道、商品与原始报价只保存一次。以完整 JSON 比较，不能把校验值碰撞当成同一报价。
type Quote = readonly [channel: string, productId: string, checksum: string, payload?: unknown];
type Delivery = readonly [seq: number, createdAtMs: number, committedAtMs: number, quote: number];
type Segment = readonly [firstOrder: string, quotes: Quote[], deliveries: Delivery[]];

function seal(rows: Archived[]): Segment {
    const ids = new Map<string, number>();
    const quotes: Quote[] = [];
    const deliveries: Delivery[] = [];
    for (const [, seq, channel, product, created, committed, checksum, payload] of rows) {
        const quote: Quote =
            payload === undefined ? [channel, product, checksum] : [channel, product, checksum, payload];
        const identity = JSON.stringify(quote);
        let index = ids.get(identity);
        if (index === undefined) {
            index = quotes.length;
            ids.set(identity, index);
            quotes.push(quote);
        }
        deliveries.push([seq, created, committed!, index]);
    }
    return [rows[0][0], quotes, deliveries];
}

function validSegment(value: unknown, anchor: string): value is Segment {
    if (!Array.isArray(value) || value.length !== 3 || value[0] !== anchor) return false;
    const [, quotes, rows] = value;
    return (
        Array.isArray(quotes) &&
        quotes.length <= WIDTH &&
        quotes.every(
            (quote) =>
                Array.isArray(quote) &&
                (quote.length === 3 || quote.length === 4) &&
                typeof quote[0] === 'string' &&
                typeof quote[1] === 'string' &&
                typeof quote[2] === 'string',
        ) &&
        Array.isArray(rows) &&
        rows.length === WIDTH &&
        rows.every(
            (row) =>
                Array.isArray(row) &&
                row.length === 4 &&
                Number.isSafeInteger(row[0]) &&
                row[0] > 0 &&
                Number.isFinite(row[1]) &&
                Number.isFinite(row[2]) &&
                Number.isInteger(row[3]) &&
                row[3] >= 0 &&
                row[3] < quotes.length,
        )
    );
}

function address(id: string) {
    let offset = id.length;
    while (offset && id.charCodeAt(offset - 1) >= 48 && id.charCodeAt(offset - 1) <= 57) offset--;
    if (offset === id.length || id[offset] === '0') return;
    const ordinal = Number(id.slice(offset));
    if (!Number.isSafeInteger(ordinal)) return;
    const first = ordinal - ((ordinal - 1) % WIDTH);
    return { prefix: id.slice(0, offset), first, offset: ordinal - first };
}

function addSegment(index: ArchiveIndex, prefix: string, first: number): ArchiveIndex {
    const result: SegmentRange[] = [];
    let start = first,
        end = first;
    for (const range of index) {
        if (range[0] === prefix && range[2] === first - WIDTH) start = range[1];
        else if (range[0] === prefix && range[1] === first + WIDTH) end = range[2];
        else result.push(range);
    }
    result.push([prefix, start, end]);
    return result;
}

function archiveKey<T>(id: string, validate: PersistKey<T>['validate']): PersistKey<T> {
    return {
        id,
        validate,
        version: 1,
        defaultValue: () => {
            throw new ForgeError('FORGE_RECEIPT_UNCERTAIN', 'Missing archived receipt');
        },
    };
}

/** 通过账本同一事务读写归档，主备槽与区间索引在同一笔 WAL 中发布。 */
export class ReceiptArchive {
    private readonly root: string;
    constructor(
        private readonly disk: StorageBackend,
        private readonly namespace: string,
        private readonly ledgerId: string,
    ) {
        this.root = 'receipt/' + encodeURIComponent(ledgerId) + '/';
    }

    /** 只验证紧凑的区间目录，具体收据在按单读取时验证。 */
    static validIndex(index: unknown): index is ArchiveIndex {
        return (
            Array.isArray(index) &&
            index.every(
                (range) =>
                    Array.isArray(range) &&
                    range.length === 3 &&
                    typeof range[0] === 'string' &&
                    Number.isSafeInteger(range[1]) &&
                    range[1] > 0 &&
                    range[1] % WIDTH === 1 &&
                    Number.isSafeInteger(range[2]) &&
                    range[2] >= range[1] &&
                    range[2] % WIDTH === 1,
            )
        );
    }

    /** 汇总已封存段数，不需要加载段内容。 */
    static count(index: ArchiveIndex): number {
        return index.reduce((total, [, start, end]) => total + (end - start) / WIDTH + 1, 0);
    }

    private single(id: string) {
        return archiveKey(this.root + encodeURIComponent(id), (v): v is Archived => validRow(v, id));
    }

    private segment(prefix: string, first: number) {
        return archiveKey(this.root + 'segments/' + encodeURIComponent(prefix + first), (v): v is Segment =>
            validSegment(v, prefix + first),
        );
    }

    /** 读取单张收据。已封存段损坏时，只接受独立核对后补写的该笔收据。 */
    read(id: string, { segments, lastSeq }: { segments: ArchiveIndex; lastSeq: number }): ReceiptRecord | undefined {
        const location = address(id);
        let segmentEvidence = false;
        if (location) {
            const indexed = segments.some(
                ([prefix, start, end]) =>
                    prefix === location.prefix && location.first >= start && location.first <= end,
            );
            // 账本可能恢复到了封段前。即使索引未命中，也要检查该单号唯一对应的物理段。
            const key = this.segment(location.prefix, location.first);
            const result = readStoredSlot(this.disk, this.namespace, key, 'newest');
            segmentEvidence = indexed || result !== undefined;
            if (
                indexed &&
                result &&
                hasReadValue(result) &&
                result.seq <= lastSeq &&
                result.value[2][WIDTH - 1][0] === result.seq
            ) {
                const [, quotes, rows] = result.value;
                const [seq, createdAtMs, committedAtMs, quote] = rows[location.offset];
                const [channel, productId, checksum, payload] = quotes[quote];
                return {
                    orderId: id,
                    status: 'committed',
                    seq,
                    createdAtMs,
                    committedAtMs,
                    channel,
                    productId,
                    checksum,
                    payload,
                };
            }
            if (result?.status === 'incompatible') throw new ForgeError('FORGE_STORAGE_INCOMPATIBLE', key.id);
        }

        const single = this.single(id);
        const result = readStoredSlot(this.disk, this.namespace, single, 'newest');
        if (!segmentEvidence && !result) return;
        // 缺索引或段损坏时仍可凭独立到账证据逐单核对。旧取消记录不能覆盖整段已发放的证据。
        if (
            result &&
            hasReadValue(result) &&
            result.seq === result.value[1] &&
            result.seq <= lastSeq &&
            (!segmentEvidence || result.value[5] !== null)
        )
            return unpack(result.value);
        if (result?.status === 'incompatible') throw new ForgeError('FORGE_STORAGE_INCOMPATIBLE', single.id);
        throw new ForgeError('FORGE_RECEIPT_UNCERTAIN', 'Archived receipt requires independent delivery evidence', {
            ledgerId: this.ledgerId,
            orderId: id,
        });
    }

    /** 拆散或损坏的组不做清理。核对时只修复当笔，其他订单证据原样保留。 */
    write(receipt: ReceiptRecord, index: ArchiveIndex, repair = false): ArchiveIndex {
        const location = address(receipt.orderId);
        if (!repair && receipt.status === 'committed' && location?.offset === WIDTH - 1) {
            const { prefix, first } = location;
            const next = addSegment(index, prefix, first);
            if (next.length <= MAX_RANGES && this.trySeal(prefix, first, receipt)) return next;
        }
        writeDualSlot(this.disk, this.namespace, this.single(receipt.orderId), pack(receipt), receipt.seq);
        return index;
    }

    private trySeal(prefix: string, first: number, receipt: ReceiptRecord): boolean {
        const rows: Archived[] = [];
        const slots = [];
        for (let i = 0; i < WIDTH - 1; i++) {
            const key = this.single(prefix + (first + i));
            const paths = slotPaths(this.namespace, key.id);
            const result = readStoredSlot(this.disk, this.namespace, key, 'newest');
            if (
                !result ||
                result.status !== 'loaded' ||
                result.seq !== result.value[1] ||
                result.seq >= receipt.seq ||
                result.value[5] === null ||
                this.disk.getItem(paths.primary) !== this.disk.getItem(paths.backup)
            )
                return false;
            rows.push(result.value);
            slots.push(paths);
        }
        rows.push(pack(receipt));
        writeDualSlot(this.disk, this.namespace, this.segment(prefix, first), seal(rows), receipt.seq);
        for (const slot of slots) {
            this.disk.removeItem(slot.primary);
            this.disk.removeItem(slot.backup);
        }
        return true;
    }
}
