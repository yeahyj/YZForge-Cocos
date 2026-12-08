/** 事务草稿在持久提交后发布信号值所需的最小写入接口。 */
interface Writable<T> {
    /** 将暂存值应用到目标信号。 */
    write(value: T): void;
}

/** 同一次事务中按信号对象暂存的最终值与发布操作。 */
type Draft = Map<object, { value: unknown; publish(): void }>;
let draft: Draft | undefined;
let effects: { start(): void; discard(): void }[] | undefined;
/** 在事务内暂存新建副作用，提交后启动、回滚时丢弃。返回是否已由事务接管。 */
export function deferDraftEffect(start: () => void, discard: () => void): boolean {
    if (!effects) return false;
    effects.push({ start, discard });
    return true;
}

/** 判断当前事务是否已有未发布的信号写入。 */
export function hasDraftWrites(): boolean {
    return !!draft?.size;
}

/** 临时从已提交信号视图中读取，用于维护对外可见的版本关系。 */
export function withCommittedSignals<T>(read: () => T): T {
    const previous = draft;
    draft = undefined;
    try {
        return read();
    } finally {
        draft = previous;
    }
}

/** 优先读取当前事务暂存的信号值，没有草稿时使用已有值。 */
export function readSignalDraft<T>(target: Writable<T>, fallback: T): T {
    const entry = draft?.get(target);
    return entry ? (entry.value as T) : fallback;
}

/** 将本次写入保存在当前事务，返回 false 表示调用方应直接写入。 */
export function stageSignalWrite<T>(target: Writable<T>, value: T): boolean {
    if (!draft) return false;
    draft.set(target, { value, publish: () => target.write(value) });
    return true;
}

/** 收集事务内的信号更新，返回持久提交成功后的发布函数。回调抛错时丢弃暂存改动。 */
export function collectSignalWrites(apply: () => void): () => void {
    const writes: Draft = new Map();
    const previous = draft;
    const previousEffects = effects;
    const created: NonNullable<typeof effects> = [];
    draft = writes;
    effects = created;
    try {
        apply();
    } catch (error) {
        for (const item of created) item.discard();
        throw error;
    } finally {
        draft = previous;
        effects = previousEffects;
    }
    return () => {
        for (const entry of writes.values()) entry.publish();
        let failure: { error: unknown } | undefined;
        for (const item of created) {
            try {
                item.start();
            } catch (error) {
                failure ??= { error };
            }
        }
        if (failure) throw failure.error;
    };
}
