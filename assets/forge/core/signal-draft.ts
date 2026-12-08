interface Writable<T> {
    write(value: T): void;
}

type Draft = Map<object, { value: unknown; publish(): void }>;
let draft: Draft | undefined;
let effects: { start(): void; discard(): void }[] | undefined;
export function deferDraftEffect(start: () => void, discard: () => void): boolean {
    if (!effects) return false;
    effects.push({ start, discard });
    return true;
}

export function hasDraftWrites(): boolean {
    return !!draft?.size;
}

/** Refresh committed dependency versions without observing speculative writes. */
export function withCommittedSignals<T>(read: () => T): T {
    const previous = draft;
    draft = undefined;
    try {
        return read();
    } finally {
        draft = previous;
    }
}

export function readSignalDraft<T>(target: Writable<T>, fallback: T): T {
    const entry = draft?.get(target);
    return entry ? (entry.value as T) : fallback;
}

export function stageSignalWrite<T>(target: Writable<T>, value: T): boolean {
    if (!draft) return false;
    draft.set(target, { value, publish: () => target.write(value) });
    return true;
}

/** Discard all private writes if apply throws. Publish only after the durable commit point. */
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
