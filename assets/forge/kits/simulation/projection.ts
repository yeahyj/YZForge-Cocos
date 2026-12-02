/** Immutable publication by domain revision and presentation time. A failed projection is retried on the next read. */
export class RevisionProjection<T extends object> {
    private value?: Readonly<T>;
    private revision = -1;
    private time = -1;
    constructor(
        private readonly project: (previous: Readonly<T> | undefined, sameRevision: boolean, time: number) => T,
    ) {}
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
/** Copy only the changed suffix. Equal records keep their identities across published frames. */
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
