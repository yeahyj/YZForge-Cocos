interface Writable<T> {
    write(value: T): void;
}

let undo: Map<object, () => void> | undefined;

/** Capture the first value written within a synchronous storage transaction. */
export function rememberSignalWrite<T>(target: Writable<T>, value: T): void {
    if (undo && !undo.has(target)) undo.set(target, () => target.write(value));
}

export function withSignalRollback<T>(apply: () => T): T {
    const parent = undo;
    const changes = new Map<object, () => void>();
    undo = changes;
    try {
        const result = apply();
        if (parent) for (const [target, restore] of changes) if (!parent.has(target)) parent.set(target, restore);
        return result;
    } catch (error) {
        undo = undefined;
        for (const restore of Array.from(changes.values()).reverse()) restore();
        throw error;
    } finally {
        undo = parent;
    }
}
