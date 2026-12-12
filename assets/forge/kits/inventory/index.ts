import { forgeInvariant } from '../../core/errors.ts';

/** 同种物品合并保存一行，实际占用的格数按堆叠上限向上取整。 */
export interface ItemAmount<K extends string | number> {
    readonly item: K;
    readonly amount: number;
}

/** 数量不足或空间不足。shortfall 始终使用物品数量，可直接用于界面提示。 */
export interface InventoryFailure<K extends string | number> {
    readonly ok: false;
    readonly reason: 'shortfall' | 'full';
    readonly item: K;
    readonly shortfall: number;
}

/** 结果携带完整的新清单，失败不会返回部分变更。 */
export type InventoryPlan<K extends string | number> =
    | InventoryFailure<K>
    | { readonly ok: true; readonly contents: readonly ItemAmount<K>[]; readonly usedSlots: number };

/** 跨容器移动。两份结果必须在同一个事务内应用。 */
export type TransferPlan<K extends string | number> =
    | InventoryFailure<K>
    | { readonly ok: true; readonly source: readonly ItemAmount<K>[]; readonly destination: readonly ItemAmount<K>[] };

function aggregate<K extends string | number>(items: readonly ItemAmount<K>[]) {
    const totals = new Map<K, number>();
    for (const { item, amount } of items) {
        const total = (totals.get(item) ?? 0) + amount;
        forgeInvariant(
            Number.isSafeInteger(amount) && amount > 0 && Number.isSafeInteger(total),
            'FORGE_INVENTORY_AMOUNT',
            'Expected positive safe integer item amounts and totals',
        );
        totals.set(item, total);
    }
    return totals;
}

/** 共享一套容量和堆叠规则的容器。配置一次，按需对外部快照做纯计算。 */
export class Inventory<K extends string | number> {
    private readonly stackLimit: (item: K) => number;
    readonly capacity: number;

    /** capacity 是格数，stackLimit 应从固定的配置中返回每格最大数量。 */
    constructor(capacity: number, stackLimit: (item: K) => number) {
        forgeInvariant(
            Number.isSafeInteger(capacity) && capacity >= 0,
            'FORGE_INVENTORY_CAPACITY',
            'Expected a nonnegative safe integer capacity',
        );
        this.capacity = capacity;
        this.stackLimit = stackLimit;
    }

    /** 在加载存档时校验物品 ID、数量、唯一性和容量。允许空清单。 */
    validate(value: unknown, isItem: (id: unknown) => id is K): value is ItemAmount<K>[] {
        if (!Array.isArray(value)) return false;
        const seen = new Set<K>();
        let slots = 0;
        for (const row of value) {
            if (!row || !isItem(row.item) || seen.has(row.item)) return false;
            if (!Number.isSafeInteger(row.amount) || row.amount <= 0) return false;
            seen.add(row.item);
            slots += Math.ceil(row.amount / this.limit(row.item));
            if (slots > this.capacity) return false;
        }
        return true;
    }

    /** 先扣除材料再放入产物，优先填满已有的堆叠。只按物品种类计算，空间开销与数量无关。 */
    plan(
        contents: readonly ItemAmount<K>[],
        change: { readonly take?: readonly ItemAmount<K>[]; readonly add?: readonly ItemAmount<K>[] },
    ): InventoryPlan<K> {
        const take = change.take && aggregate(change.take);
        const add = change.add && aggregate(change.add);
        return this.apply(contents, take, add);
    }

    /** 目标容器可以使用独立的格数和堆叠上限。输入应分别来自两个不同的容器。 */
    transferTo(
        source: readonly ItemAmount<K>[],
        target: Inventory<K>,
        destination: readonly ItemAmount<K>[],
        items: readonly ItemAmount<K>[],
    ): TransferPlan<K> {
        forgeInvariant(
            source !== destination,
            'FORGE_INVENTORY_SAME_CONTAINER',
            'Transfer requires two separate inventory snapshots',
        );
        const totals = aggregate(items);
        const debit = this.apply(source, totals);
        if (!debit.ok) return debit;
        const credit = target.apply(destination, undefined, totals);
        if (!credit.ok) return credit;
        return { ok: true, source: debit.contents, destination: credit.contents };
    }

    private apply(
        contents: readonly ItemAmount<K>[],
        take?: ReadonlyMap<K, number>,
        add?: ReadonlyMap<K, number>,
    ): InventoryPlan<K> {
        const rows = new Map<K, ItemAmount<K>>();
        for (const row of contents) rows.set(row.item, row);
        for (const [item, count] of take ?? []) {
            const amount = (rows.get(item)?.amount ?? 0) - count;
            if (amount < 0) return { ok: false, reason: 'shortfall', item, shortfall: -amount };
            if (amount === 0) rows.delete(item);
            else rows.set(item, { item, amount });
        }

        let usedSlots = 0;
        for (const { item, amount } of rows.values()) usedSlots += Math.ceil(amount / this.limit(item));
        for (const [item, count] of add ?? []) {
            const before = rows.get(item)?.amount ?? 0;
            const amount = before + count;
            forgeInvariant(Number.isSafeInteger(amount), 'FORGE_INVENTORY_OVERFLOW', 'Too many items');
            const limit = this.limit(item);
            const otherSlots = usedSlots - Math.ceil(before / limit);
            usedSlots = otherSlots + Math.ceil(amount / limit);
            if (usedSlots > this.capacity) {
                const shortfall = amount - (this.capacity - otherSlots) * limit;
                return { ok: false, reason: 'full', item, shortfall };
            }
            rows.set(item, { item, amount });
        }
        return { ok: true, contents: Array.from(rows.values()), usedSlots };
    }

    private limit(item: K): number {
        const limit = this.stackLimit(item);
        forgeInvariant(
            Number.isSafeInteger(limit) && limit > 0,
            'FORGE_INVENTORY_STACK',
            'Expected a positive safe integer stack limit',
        );
        return limit;
    }
}
