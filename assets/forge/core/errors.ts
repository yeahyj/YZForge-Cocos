/** 带稳定错误码与上下文的框架异常，可根据 code 选择恢复或提示方式。 */

export class ForgeError extends Error {
    /** 机器可读的错误标识，如 FORGE_SCOPE_DISPOSED。 */
    readonly code: string;
    /** 用于定位问题的附加上下文。 */
    readonly details?: Readonly<Record<string, unknown>>;

    /** 传入错误码、可读消息以及可选的诊断信息。 */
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

/** 断言调用前提。条件失败时用给定错误码和上下文抛出 ForgeError。 */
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

/** 检查值是否提供可调用的 then，用于识别会异步完成的结果。 */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof (value as { then?: unknown }).then === 'function'
    );
}

/** 检查回调是否为可调用的同步函数。context 用于在错误中指出哪个接口收到了异步回调。 */
export function assertSyncFunction(fn: unknown, context: string): void {
    forgeInvariant(typeof fn === 'function', 'FORGE_INVALID_CALLBACK', `${context} requires a function`);
    const ctorName = (fn as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'AsyncFunction' || ctorName === 'AsyncGeneratorFunction') {
        throw new ForgeError('FORGE_ASYNC_FORBIDDEN', `${context} cannot accept an async function`);
    }
}

/** 检查同步接口的实际返回值，遇到 Promise 或 thenable 时抛错。 */
export function assertSyncValue<T>(value: T, context: string): T {
    if (isPromiseLike(value)) {
        void Promise.resolve(value).catch(() => {});
        throw new ForgeError('FORGE_ASYNC_FORBIDDEN', `${context} must be synchronous and cannot return a Promise`);
    }
    return value;
}
