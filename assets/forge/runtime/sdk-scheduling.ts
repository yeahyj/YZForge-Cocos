import type { ScopeContract } from '../contracts';

import { SdkError } from './sdk-contracts';
import { scopeDisposedError } from './sdk-lifecycle';
import type { ChannelSdkSession } from './channel-sdk-session';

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

export async function waitPhysicalIdle(sdk: ChannelSdkSession): Promise<void> {
    while (sdk.inFlightPhysical.size > 0) {
        await Promise.allSettled(Array.from(sdk.inFlightPhysical));
    }
}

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

export function clearListeners(sdk: ChannelSdkSession): void {
    for (const sub of [...Array.from(sdk.showListeners), ...Array.from(sdk.hideListeners)]) {
        sub.remove();
    }
}

export function refreshBanners(sdk: ChannelSdkSession): void {
    for (const banner of sdk.banners) banner.refresh();
}

export function unsupported(feature: string): SdkError {
    return new SdkError('SDK_UNSUPPORTED', `当前 SDK 不支持${feature}`);
}

export function assertActiveScope(scope: ScopeContract): void {
    if (scope.disposed) {
        throw scopeDisposedError(scope);
    }
}
