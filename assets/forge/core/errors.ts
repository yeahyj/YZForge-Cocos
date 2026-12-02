/**
 * Forge Next Core Error & Runtime Invariant Primitives.
 * Zero engine dependencies.
 */

export class ForgeError extends Error {
    readonly code: string;
    readonly details?: Readonly<Record<string, unknown>>;

    constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
        super(`[${code}] ${message}`);
        this.name = 'ForgeError';
        this.code = code;
        if (details !== undefined) {
            this.details = Object.freeze({ ...details });
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export function forgeInvariant(
    condition: unknown,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
): asserts condition {
    if (!condition) {
        throw new ForgeError(code, message, details);
    }
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

/**
 * Rejects `async` functions upfront before invocation so side effects never partially execute.
 */
export function assertSyncFunction(fn: unknown, context: string): void {
    forgeInvariant(typeof fn === 'function', 'FORGE_INVALID_CALLBACK', `${context} requires a function`);
    const ctorName = (fn as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'AsyncFunction' || ctorName === 'AsyncGeneratorFunction') {
        throw new ForgeError('FORGE_ASYNC_FORBIDDEN', `${context} cannot accept an async function`);
    }
}

/**
 * Rejects Promise/PromiseLike return values at runtime and silences unhandled rejection noise.
 */
export function assertSyncValue<T>(value: T, context: string): T {
    if (isPromiseLike(value)) {
        void Promise.resolve(value).catch(() => {});
        throw new ForgeError('FORGE_ASYNC_FORBIDDEN', `${context} must be synchronous and cannot return a Promise`);
    }
    return value;
}
