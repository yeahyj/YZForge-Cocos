import type { ScopeContract } from '../contracts';
import { ScopedListeners } from '../core/scope.ts';
import { type LaunchInfo, SdkError } from './sdk-contracts.ts';
import { scopeDisposedError } from './sdk-lifecycle.ts';
import type { ChannelSdkSession } from './channel-sdk-session';
import { assertActiveScope } from './sdk-scheduling.ts';

/** 管理渠道初始化、前后台监听及停用。关闭后不允许重新初始化。 */
export class SdkOperations {
    private initialization?: Promise<void>;
    private closing?: Promise<void>;
    private readonly shown = new ScopedListeners<[LaunchInfo]>();
    private readonly hidden = new ScopedListeners<[]>();
    private readonly subscriptions = new Set<() => void>();
    private detachOwner = () => {};
    private state: 'idle' | 'starting' | 'ready' | 'failed' | 'closing' | 'closed' = 'idle';

    constructor(private readonly sdk: ChannelSdkSession) {}

    get phase() {
        return this.state;
    }
    get isClosed() {
        return this.state === 'closing' || this.state === 'closed';
    }

    attach(): void {
        this.detachOwner = this.sdk.owner.onDispose(() => this.dispose());
        const { adapter, owner, privacy } = this.sdk;
        const recorder = adapter.recorder;
        if (privacy && recorder) {
            // 启动确认后录屏独立于调用方存活，撤销授权时也要停掉已经开始的采集。
            this.subscriptions.add(
                privacy.status.subscribe(() => {
                    if (privacy.consented || this.state !== 'ready' || recorder.snapshot().state !== 'recording')
                        return;
                    void this.sdk.calls
                        .invokeImmediate(owner, (signal) => recorder.stop(signal))
                        .catch((error) => {
                            if (!this.isClosed) console.error('[Forge] Recorder stop failed', error);
                        });
                }, owner),
            );
        }
    }

    initialize(): Promise<void> {
        const sdk = this.sdk;
        if (this.isClosed || sdk.owner.disposed) return Promise.reject(scopeDisposedError(sdk.owner));
        if (this.initialization) return this.initialization;
        this.state = 'starting';
        this.initialization = sdk.calls
            .run(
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
                    if (this.isClosed) throw scopeDisposedError(sdk.owner);
                    this.state = 'ready';
                },
                (error) => {
                    if (!this.isClosed) this.state = 'failed';
                    throw error;
                },
            );
        return this.initialization;
    }

    private assertActive(): void {
        assertActiveScope(this.sdk.owner);
        if (this.isClosed) throw scopeDisposedError(this.sdk.owner);
    }

    /** 同时绑定业务作用域和 SDK 会话，覆盖显式关闭会话而业务仍存活的情况。 */
    onFeedStatus(owner: ScopeContract, callback: (status: 'feedEnter' | 'feedExit') => void): void {
        assertActiveScope(owner);
        this.assertActive();
        let detach = () => {};
        let active = true;
        const unregister = this.sdk.adapter.onFeedStatus?.((value) => {
            if (active && !owner.disposed && !this.sdk.owner.disposed && !this.isClosed) callback(value);
        });
        if (!unregister) return;
        const remove = () => {
            if (!active) return;
            active = false;
            this.subscriptions.delete(remove);
            detach();
            unregister();
        };
        if (owner.disposed || this.isClosed) remove();
        else {
            this.subscriptions.add(remove);
            detach = owner.onDispose(remove);
        }
    }

    onShow(callback: (launch: LaunchInfo) => void, owner: ScopeContract) {
        this.assertActive();
        return this.shown.subscribe(callback, owner);
    }

    onHide(callback: () => void, owner: ScopeContract) {
        this.assertActive();
        return this.hidden.subscribe(callback, owner);
    }

    notifyVisibility(visible: boolean): void {
        const sdk = this.sdk;
        if (this.state !== 'ready' || sdk.owner.disposed) return;
        sdk.visible = visible;
        if (visible) sdk.lastEntryTime = Date.now();
        sdk.banners.refresh();
        if (visible) this.shown.emit(sdk.lifecycle.getEnterOptions());
        else this.hidden.emit();
    }

    dispose(): void {
        if (!this.isClosed) void this.sdk.owner.guardAsync(this.close(), undefined, 'sdk.close').catch(() => {});
    }

    /** 先发布关闭任务，再执行同步取消，避免宿主的回调重入并多次销毁。 */
    close(): Promise<void> {
        if (this.closing) return this.closing;
        this.state = 'closing';
        let resolve!: () => void, reject!: (error: unknown) => void;
        this.closing = new Promise<void>((ok, fail) => {
            resolve = ok;
            reject = fail;
        });
        void this.shutdown()
            .finally(() => {
                this.state = 'closed';
            })
            .then(resolve, reject);
        return this.closing;
    }

    private async shutdown(): Promise<void> {
        const sdk = this.sdk;
        let failures = 0;
        this.detachOwner();
        try {
            sdk.rewarded?.dispose();
        } catch {
            failures++;
        }
        this.shown.clear();
        this.hidden.clear();
        for (const remove of this.subscriptions) {
            try {
                remove();
            } catch {
                failures++;
            }
        }
        sdk.calls.cancelAll();
        const banners = sdk.banners.close();
        const adapters = [...sdk.adapters].reverse();
        const stopped = await Promise.allSettled(adapters.map(async (adapter) => adapter.stop?.()));
        failures += stopped.filter((r) => r.status === 'rejected').length;
        failures += await banners;
        await sdk.calls.whenIdle();
        for (const adapter of adapters) {
            try {
                await adapter.dispose?.();
            } catch {
                failures++;
            }
        }
        if (failures) throw new SdkError('SDK_CLEANUP_FAILED', failures + ' 项 SDK 停止或销毁失败');
    }
}
