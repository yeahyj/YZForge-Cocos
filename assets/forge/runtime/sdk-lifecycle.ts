import type { ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors';
import type { HttpAbortSignal } from './http';
import { type LaunchInfo, SdkError, type SdkPlatformRegistration, type SdkRuntime } from './sdk-contracts';

export function resolveSdkRuntime(
    fallback: SdkRuntime,
    platforms: readonly SdkPlatformRegistration[] = [],
): SdkRuntime {
    const ids = new Set<string>();
    for (const platform of platforms) {
        if (!/^[a-z][a-z0-9_-]*$/.test(platform.id) || ids.has(platform.id)) {
            throw new SdkError('SDK_PLATFORM_INVALID', '平台登记 ID 无效或重复');
        }
        ids.add(platform.id);
    }
    const available = platforms.filter((platform) => platform.isAvailable());
    if (available.length > 1) {
        throw new SdkError('SDK_PLATFORM_AMBIGUOUS', '多个自定义平台同时命中宿主检测');
    }
    return Object.freeze({ ...fallback, platform: available[0]?.id ?? fallback.platform });
}

interface AbortControllerHandle {
    readonly signal: HttpAbortSignal;
    abort(reason: unknown): void;
    dispose(): void;
}

export function createSdkAbortController(): AbortControllerHandle {
    let aborted = false;
    let reason: unknown;
    const listeners = new Set<(err: unknown) => void>();

    const abort = (nextReason: unknown) => {
        if (aborted) return;
        aborted = true;
        reason = nextReason;
        for (const fn of Array.from(listeners)) {
            listeners.delete(fn);
            fn(reason);
        }
    };

    return {
        signal: {
            get aborted() {
                return aborted;
            },
            get reason() {
                return reason;
            },
            throwIfAborted() {
                if (aborted) throw reason;
            },
            onAbort(listener) {
                if (aborted) {
                    listener(reason);
                    return () => {};
                }
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
        },
        abort,
        dispose() {
            listeners.clear();
        },
    };
}

export function scopeDisposedError(scope: ScopeContract, context = 'SDK operation'): ForgeError {
    return new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${scope.label}" disposed during ${context}`, {
        scopeId: scope.id,
        label: scope.label,
    });
}

export function isScopeDisposedError(error: unknown): boolean {
    return error instanceof ForgeError && error.code === 'FORGE_SCOPE_DISPOSED';
}

export const emptyLaunch = (): LaunchInfo => Object.freeze({ query: Object.freeze({}) });

export interface Subscription<T> {
    readonly callback: T;
    readonly owner: ScopeContract;
    active: boolean;
    remove(): void;
}
