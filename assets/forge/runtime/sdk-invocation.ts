import type { ScopeContract } from '../contracts';
import type { HttpAbortSignal } from './http';

import { SdkError } from './sdk-contracts';
import { createSdkAbortController, isScopeDisposedError, scopeDisposedError, type Subscription } from './sdk-lifecycle';
import type { ChannelSdkSession } from './channel-sdk-session';
import * as sdkScheduling from './sdk-scheduling';

export function invokeImmediate<T>(
    sdk: ChannelSdkSession,
    owner: ScopeContract,
    action: (signal: HttpAbortSignal) => Promise<T>,
    timeoutMs = sdk.config.sdk.timeoutMs,
): Promise<T> {
    if (owner.disposed) return Promise.reject(scopeDisposedError(owner));
    if (sdk.phase !== 'ready') return Promise.reject(new SdkError('SDK_NOT_READY', 'SDK 尚未完成初始化'));
    if (sdk.owner.disposed) return Promise.reject(scopeDisposedError(sdk.owner));

    const promise = new Promise<T>((resolve, reject) => {
        const operation = createSdkAbortController();
        let done = false;
        let detachOwner = () => {};
        let detachApp = () => {};
        const abortFromScope = (reason: unknown) => finish(false, reason);
        sdk.activeOperations.add(abortFromScope);
        const timer = setTimeout(() => finish(false, new SdkError('SDK_TIMEOUT', 'SDK 调用超时')), timeoutMs);

        const finish = (success: boolean, result: unknown) => {
            if (done) return;
            done = true;
            sdk.activeOperations.delete(abortFromScope);
            if (!success) {
                operation.abort(
                    isScopeDisposedError(result) ? result : scopeDisposedError(owner, 'SDK operation abort'),
                );
            }
            clearTimeout(timer);
            detachOwner();
            detachApp();
            operation.dispose();
            if (success) resolve(result as T);
            else reject(result);
        };

        detachOwner = owner.onDispose(() => finish(false, scopeDisposedError(owner)));
        detachApp = sdk.owner.onDispose(() => finish(false, scopeDisposedError(sdk.owner)));
        if (done) {
            detachOwner();
            detachApp();
            return;
        }
        try {
            operation.signal.throwIfAborted();
            const physical = sdkScheduling.trackPhysical(
                sdk,
                Promise.resolve(action(operation.signal)),
                'sdk.operation',
            );
            void physical.then(
                (value) => finish(true, value),
                (error: unknown) => finish(false, error),
            );
        } catch (error) {
            finish(false, error);
        }
    });
    return owner.guardAsync(promise, undefined, 'sdk');
}

export function invoke<T>(
    sdk: ChannelSdkSession,
    owner: ScopeContract,
    action: (signal: HttpAbortSignal) => Promise<T>,
    timeoutMs = sdk.config.sdk.timeoutMs,
): Promise<T> {
    if (owner.disposed) return Promise.reject(scopeDisposedError(owner));
    if (sdk.owner.disposed || sdk.phase === 'closed') return Promise.reject(scopeDisposedError(sdk.owner));
    if (sdk.phase !== 'ready') return Promise.reject(new SdkError('SDK_NOT_READY', 'SDK 尚未完成初始化'));
    return owner.guardAsync(wait(sdk, owner, action, timeoutMs), undefined, 'sdk');
}

export function wait<T>(
    sdk: ChannelSdkSession,
    owner: ScopeContract,
    action: (signal: HttpAbortSignal) => Promise<T>,
    timeoutMs: number,
    label = 'sdk.operation',
): Promise<T> {
    if (owner.disposed) return Promise.reject(scopeDisposedError(owner));
    if (sdk.owner.disposed) return Promise.reject(scopeDisposedError(sdk.owner));

    return new Promise<T>((resolve, reject) => {
        const operation = createSdkAbortController();
        let done = false;
        let detachOwner = () => {};
        let detachApp = () => {};
        const abortFromScope = (reason: unknown) => finish(false, reason);
        sdk.activeOperations.add(abortFromScope);
        const timer = setTimeout(() => finish(false, new SdkError('SDK_TIMEOUT', 'SDK 调用超时')), timeoutMs);

        const finish = (success: boolean, result: unknown) => {
            if (done) return;
            done = true;
            sdk.activeOperations.delete(abortFromScope);
            if (!success) {
                operation.abort(
                    isScopeDisposedError(result) ? result : scopeDisposedError(owner, 'SDK operation abort'),
                );
            }
            clearTimeout(timer);
            detachOwner();
            detachApp();
            operation.dispose();
            if (success) resolve(result as T);
            else reject(result);
        };

        detachOwner = owner.onDispose(() => finish(false, scopeDisposedError(owner)));
        detachApp = sdk.owner.onDispose(() => finish(false, scopeDisposedError(sdk.owner)));
        if (done) {
            detachOwner();
            detachApp();
            return;
        }
        try {
            const rawPhysical = Promise.resolve().then(() => {
                operation.signal.throwIfAborted();
                return action(operation.signal);
            });
            const physical = sdkScheduling.trackPhysical(sdk, rawPhysical, label);
            void physical.then(
                (value) => finish(true, value),
                (error: unknown) => finish(false, error),
            );
        } catch (error) {
            finish(false, error);
        }
    });
}

export function subscribe<T>(
    sdk: ChannelSdkSession,
    listeners: Set<Subscription<T>>,
    callback: T,
    owner: ScopeContract,
): () => void {
    sdkScheduling.assertActiveScope(owner);
    sdkScheduling.assertActiveScope(sdk.owner);
    let detach = () => {};
    const remove = () => {
        if (!subscription.active) return;
        subscription.active = false;
        listeners.delete(subscription);
        detach();
    };
    const subscription: Subscription<T> = { callback, owner, active: true, remove };
    listeners.add(subscription);
    detach = owner.onDispose(remove);
    return remove;
}
