import type { ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors';
import type { HttpAbortSignal } from './http';
import { type LaunchInfo, SdkError, type SdkPlatformRegistration, type SdkRuntime } from './sdk-contracts';

/** 检测已登记的平台，合并实际宿主与预览标记。没有匹配时采用传入的默认环境。 */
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

/** 渠道内部用来中断异步请求并回收取消监听的句柄。 */
interface AbortControllerHandle {
    /** 交给宿主操作的取消信号。 */
    readonly signal: HttpAbortSignal;
    /** 只处理第一次取消，并告知已登记的监听者。 */
    abort(reason: unknown): void;
    /** 移除本次操作的取消监听。 */
    dispose(): void;
}

/** 为单次渠道调用创建取消信号及其控制端。 */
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

/** 构造带作用域名称和操作背景的已释放错误。 */
export function scopeDisposedError(scope: ScopeContract, context = 'SDK operation'): ForgeError {
    return new ForgeError('FORGE_SCOPE_DISPOSED', `Scope "${scope.label}" disposed during ${context}`, {
        scopeId: scope.id,
        label: scope.label,
    });
}

/** 判断错误是否代表所属作用域已释放。 */
export function isScopeDisposedError(error: unknown): boolean {
    return error instanceof ForgeError && error.code === 'FORGE_SCOPE_DISPOSED';
}

/** 返回无额外查询参数的启动信息，供没有平台入口信息时使用。 */
export const emptyLaunch = (): LaunchInfo => Object.freeze({ query: Object.freeze({}) });

/** 保存一个渠道生命周期监听及其作用域和注销状态。 */
export interface Subscription<T> {
    /** 接收事件的回调。 */
    readonly callback: T;
    /** 监听所属的作用域。 */
    readonly owner: ScopeContract;
    /** 是否仍应派发事件给此回调。 */
    active: boolean;
    /** 从监听表移除并解除所有权绑定。 */
    remove(): void;
}
