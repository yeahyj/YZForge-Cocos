import type { ScopeContract } from '../contracts';

import { SdkError } from './sdk-contracts';
import { scopeDisposedError } from './sdk-lifecycle';
import type { ChannelSdkSession } from './channel-sdk-session';

/** 通知已登记的适配器停止，等待全部响应后返回失败数。 */
export function stopAdapters(sdk: ChannelSdkSession): Promise<number> {
    if (sdk.stoppingPromise) return sdk.stoppingPromise;
    const calls = [...sdk.adapters].reverse().map((adapter) => {
        try {
            return Promise.resolve(adapter.stop?.());
        } catch (err) {
            return Promise.reject(err);
        }
    });
    sdk.stoppingPromise = Promise.allSettled(calls).then(
        (results) => results.filter((r) => r.status === 'rejected').length,
    );
    return sdk.stoppingPromise;
}

/** 等待尚在宿主侧执行的异步操作全部完成。 */
export async function waitPhysicalIdle(sdk: ChannelSdkSession): Promise<void> {
    while (sdk.inFlightPhysical.size > 0) {
        await Promise.allSettled(Array.from(sdk.inFlightPhysical));
    }
}

/** 跟踪底层 Promise 的实际结束，并将等待关系登记到会话作用域。 */
export function trackPhysical<T>(sdk: ChannelSdkSession, promise: Promise<T>, label: string): Promise<T> {
    const barrier = promise.then(
        () => undefined,
        () => undefined,
    );
    sdk.inFlightPhysical.add(barrier);
    void barrier.finally(() => {
        sdk.inFlightPhysical.delete(barrier);
    });
    void sdk.owner.guardAsync(barrier, undefined, label).catch(() => {});
    return promise;
}

/** 解除当前会话的前台与后台订阅。 */
export function clearListeners(sdk: ChannelSdkSession): void {
    for (const sub of [...Array.from(sdk.showListeners), ...Array.from(sdk.hideListeners)]) {
        sub.remove();
    }
}

/** 根据全屏占用和前后台状态重算各已挂载横幅的显示。 */
export function refreshBanners(sdk: ChannelSdkSession): void {
    for (const banner of sdk.banners) banner.refresh();
}

/** 为当前渠道缺失的能力生成含功能名的结构化错误。 */
export function unsupported(feature: string): SdkError {
    return new SdkError('SDK_UNSUPPORTED', `当前 SDK 不支持${feature}`);
}

/** 开始宿主请求或订阅前检查作用域是否仍有效。 */
export function assertActiveScope(scope: ScopeContract): void {
    if (scope.disposed) {
        throw scopeDisposedError(scope);
    }
}
