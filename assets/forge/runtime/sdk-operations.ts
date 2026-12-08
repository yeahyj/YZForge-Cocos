import { type LaunchInfo, SdkError } from './sdk-contracts';
import { scopeDisposedError } from './sdk-lifecycle';
import type { ChannelSdkSession } from './channel-sdk-session';
import * as sdkInvocation from './sdk-invocation';
import * as sdkScheduling from './sdk-scheduling';

export function fullscreenBusy(sdk: ChannelSdkSession): boolean {
    return sdk.videoBusy;
}

export function initialize(sdk: ChannelSdkSession): Promise<void> {
    if (sdk.initialization) return sdk.initialization;
    sdk.phase = 'starting';
    sdk.initialization = sdkInvocation
        .wait(
            sdk,
            sdk.owner,
            async (signal) => {
                for (const adapter of sdk.adapters) {
                    signal.throwIfAborted();
                    await adapter.initialize?.(sdk.config, signal);
                    signal.throwIfAborted();
                }
            },
            sdk.config.sdk.timeoutMs,
            'sdk.initialize',
        )
        .then(
            () => {
                if (sdk.phase !== 'closed') sdk.phase = 'ready';
            },
            (error) => {
                if (sdk.phase !== 'closed') sdk.phase = 'failed';
                throw error;
            },
        );
    return sdk.initialization;
}

export function notifyVisibility(sdk: ChannelSdkSession, visible: boolean): void {
    if (sdk.phase !== 'ready' || sdk.owner.disposed) return;
    sdk.visible = visible;
    if (visible) sdk.lastEntryTime = Date.now();
    sdkScheduling.refreshBanners(sdk);
    const launch = visible ? (sdk.platformAdapter.enter?.() ?? sdk.lifecycle.getLaunchOptions()) : undefined;
    const listeners = visible ? Array.from(sdk.showListeners) : Array.from(sdk.hideListeners);
    for (const subscription of listeners) {
        if (!subscription.active || subscription.owner.disposed || sdk.owner.disposed) continue;
        (subscription.callback as (info?: LaunchInfo) => void)(launch);
    }
}

export function inspect(sdk: ChannelSdkSession) {
    return Object.freeze({
        phase: sdk.phase,
        integration: sdk.config.sdk.integration,
        targetPlatform: sdk.config.platform,
        runtime: sdk.runtime,
        capabilities: sdk.capabilities,
        simulated: !!sdk.simulation,
        videoBusy: sdk.videoBusy,
        lastRewardedCompletedAt: sdk.lastRewardedCompletedAt,
    });
}

export function dispose(sdk: ChannelSdkSession): void {
    if (sdk.phase === 'closed' && sdk.closingPromise) return;
    const closeTask = close(sdk);
    void sdk.owner.guardAsync(closeTask, undefined, 'sdk.close').catch(() => {});
}

export function close(sdk: ChannelSdkSession): Promise<void> {
    if (sdk.closingPromise) return sdk.closingPromise;
    sdk.phase = 'closed';
    sdk.rewarded?.dispose();
    sdkScheduling.clearListeners(sdk);
    const closeError = scopeDisposedError(sdk.owner, 'SDK shutdown');
    for (const abortOp of Array.from(sdk.activeOperations)) {
        abortOp(closeError);
    }
    const stopTask = sdkScheduling.stopAdapters(sdk);
    sdk.closingPromise = (async () => {
        let failed = await stopTask;
        await sdkScheduling.waitPhysicalIdle(sdk);
        for (const adapter of [...sdk.adapters].reverse()) {
            try {
                await adapter.dispose?.();
            } catch {
                failed++;
            }
        }
        if (failed > 0) {
            throw new SdkError('SDK_CLEANUP_FAILED', `${failed} 项 SDK 停止或销毁失败`);
        }
    })();
    return sdk.closingPromise;
}
