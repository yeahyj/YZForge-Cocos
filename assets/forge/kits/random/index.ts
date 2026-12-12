import { forgeInvariant } from '../../core/errors.ts';

const UINT32_SIZE = 0x1_0000_0000;

/** 可复现的 32 位随机序列。保存 state 并传给新实例即可从下一次抽样继续。 */
export class SeededRandom {
    private cursor: number;

    /** 0 也是有效种子。各玩法应独立创建实例，避免表现层抽样影响游戏逻辑。 */
    constructor(seed: number) {
        forgeInvariant(
            Number.isInteger(seed) && seed >= 0 && seed < UINT32_SIZE,
            'FORGE_RANDOM_SEED',
            'Expected an unsigned 32-bit seed',
        );
        this.cursor = seed;
    }

    /** 可持久化的当前生成器状态。 */
    get state(): number {
        return this.cursor;
    }

    /** 用奇数步长遍历 32 位状态，再做可逆的整数混合。一个完整周期覆盖每个无符号 32 位值。 */
    nextUint32(): number {
        this.cursor = (this.cursor + 0x9e3779b9) >>> 0;
        // MurmurHash3 的 32 位终混。异或右移和乘以奇数均可逆，单权重条目也始终可达。
        let x = this.cursor;
        x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
        x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
        return (x ^ (x >>> 16)) >>> 0;
    }

    /** 返回大于等于 0 且小于 1 的数。 */
    nextFloat(): number {
        return this.nextUint32() / UINT32_SIZE;
    }

    /** 返回 [0, upperExclusive) 内整数。丢弃不满一组的尾部，避免直接取模带来的偏差。 */
    int(upperExclusive: number): number {
        forgeInvariant(
            Number.isInteger(upperExclusive) && upperExclusive > 0 && upperExclusive <= UINT32_SIZE,
            'FORGE_RANDOM_RANGE',
            'Expected an integer limit between 1 and 2^32',
        );
        const limit = UINT32_SIZE - (UINT32_SIZE % upperExclusive);
        let n = this.nextUint32();
        while (n >= limit) n = this.nextUint32();
        return n % upperExclusive;
    }

    /** 返回随机打乱的副本，保留原配表顺序。 */
    shuffle<T>(input: readonly T[]): T[] {
        const items = input.slice();
        for (let i = items.length - 1; i > 0; i--) {
            const j = this.int(i + 1);
            [items[i], items[j]] = [items[j], items[i]];
        }
        return items;
    }
}

/** 加载一组配置时建立累计权重索引，随后每次抽取通过二分查找定位。 */
export class WeightedTable<T> {
    private readonly ends: number[] = [];
    private readonly values: T[] = [];
    readonly totalWeight: number;

    /** 权重为非负整数，总和在 1 到 2^32 之间。零权重不会进入索引。 */
    constructor(entries: readonly { readonly weight: number; readonly value: T }[]) {
        let total = 0;
        for (const { weight, value } of entries) {
            if (weight === 0) continue;
            total += weight;
            forgeInvariant(
                Number.isInteger(weight) && weight > 0 && total <= UINT32_SIZE,
                'FORGE_RANDOM_WEIGHT',
                'Expected nonnegative integer weights totalling at most 2^32',
            );
            this.ends.push(total);
            this.values.push(value);
        }
        forgeInvariant(total > 0, 'FORGE_RANDOM_WEIGHT', 'Provide at least one positive weight');
        this.totalWeight = total;
    }

    /** 使用给定随机序列有放回抽样，返回原始配置值。 */
    draw(random: SeededRandom): T {
        const n = random.int(this.totalWeight);
        let low = 0;
        let high = this.ends.length - 1;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (n < this.ends[mid]) high = mid;
            else low = mid + 1;
        }
        return this.values[low];
    }
}
