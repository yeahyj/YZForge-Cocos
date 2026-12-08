/** 根据领域版本和表现时间缓存只读展示快照，适合让未变化的数据沿用原引用。 */
export class RevisionProjection<T extends object> {
    private value?: Readonly<T>;
    private revision = -1;
    private time = -1;
    /** 传投影函数，可利用旧快照和版本是否相同的信息复用已有对象。 */
    constructor(
        private readonly project: (previous: Readonly<T> | undefined, sameRevision: boolean, time: number) => T,
    ) {}
    /** 按版本和时间读取，二者相同时直接返回上次快照。投影抛错后下次读取会重试。 */
    read(revision: number, time = 0): Readonly<T> {
        const sameRevision = this.value !== undefined && revision === this.revision;
        if (sameRevision && time === this.time) return this.value!;
        const next = Object.freeze(this.project(this.value, sameRevision, time));
        this.value = next;
        this.revision = revision;
        this.time = time;
        return next;
    }
}
/** 将一组记录投影为只读数组。select 可返回原对象保留引用，所有项不变时复用原数组。 */
export function projectSlice<T, V>(
    previous: readonly V[] | undefined,
    source: Iterable<T>,
    select: (value: T, old: V | undefined, index: number) => V,
): readonly V[] {
    let next: V[] | undefined = previous ? undefined : [];
    let count = 0;
    for (const value of source) {
        const old = previous?.[count];
        const current = select(value, old, count);
        if (!next && (count >= previous!.length || current !== old)) next = previous!.slice(0, count);
        next?.push(current);
        count++;
    }
    if (next) return Object.freeze(next);
    return count === previous!.length ? previous! : Object.freeze(previous!.slice(0, count));
}
