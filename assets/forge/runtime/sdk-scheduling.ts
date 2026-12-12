import type { ScopeContract } from '../contracts';
import { ForgeError } from '../core/errors';
import { createOperationController, type HttpAbortSignal } from './http';
import { SdkError, type BannerHandle } from './sdk-contracts';
import { scopeDisposedError } from './sdk-lifecycle';
import type { ChannelSdkSession } from './channel-sdk-session';

/** 进入宿主前复核授权。等待加载时撤销授权或退出页面都必须中断展示。 */
export function beginVideo<T>(
    sdk: ChannelSdkSession,
    play: (signal: HttpAbortSignal) => Promise<T>,
    parent?: HttpAbortSignal,
) {
    const controller = createOperationController();
    const detach = parent?.onAbort(controller.abort);
    const privacy = sdk.privacy;
    const unsubscribe = privacy?.status.subscribe(() => {
        if (!privacy.consented) controller.abort(new ForgeError('FORGE_PRIVACY_BLOCKED', '广告授权已撤销'));
    }, sdk.owner);
    const request = Promise.resolve().then(async () => {
        try {
            controller.signal.throwIfAborted();
            privacy?.assertConsented('sdk.ads.video');
            const result = await play(controller.signal);
            controller.signal.throwIfAborted();
            return result;
        } finally {
            unsubscribe?.();
            detach?.();
            controller.dispose();
        }
    });
    return { request, abort: controller.abort };
}

/** 由会话和挂载方共同拥有横幅。任一方结束都立即停止刷新并追踪宿主清理。 */
export class SessionBanners {
    private readonly mounted = new Set<{ refresh(): void; dispose(): Promise<void> }>();
    private readonly cleaning = new Set<Promise<void>>();
    private cleanupFailures = 0;
    private detachPrivacy?: () => void;
    constructor(private readonly sdk: ChannelSdkSession) {}

    mount(placement: string, owner: ScopeContract): BannerHandle {
        const sdk = this.sdk;
        assertActiveScope(owner);
        assertActiveScope(sdk.owner);
        if (sdk.operations.phase !== 'ready') throw new SdkError('SDK_NOT_READY', 'SDK 尚未就绪');
        sdk.privacy?.assertConsented('sdk.ads.banner');
        if (!sdk.adapter.banner) throw unsupported('Banner');
        const id = adUnitId(sdk, placement);
        const native = sdk.adapter.banner(id);
        let top: number | null = null;
        let cleanup: Promise<void> | undefined;
        let detach = () => {};
        const entry = {
            refresh: () =>
                native.setBottomSpace(sdk.visible && !sdk.videoBusy && sdk.privacy?.consented !== false ? top : null),
            dispose: () => {
                if (cleanup) return cleanup;
                this.mounted.delete(entry);
                if (!this.mounted.size) {
                    this.detachPrivacy?.();
                    this.detachPrivacy = undefined;
                }
                detach();
                cleanup = Promise.resolve().then(() => native.dispose());
                this.cleaning.add(cleanup);
                const done = () => {
                    this.cleaning.delete(cleanup!);
                };
                void cleanup.then(done, () => {
                    this.cleanupFailures++;
                    done();
                });
                // dispose 会在微任务中执行，先撤掉本帧已经排队的展示。
                if (top !== null) {
                    try {
                        native.setBottomSpace(null);
                    } catch (error) {
                        console.error('[Forge] Banner hide failed', error);
                    }
                }
                return cleanup;
            },
        };
        if (owner.disposed || sdk.owner.disposed || sdk.operations.isClosed) {
            void entry.dispose();
            throw scopeDisposedError(owner);
        }
        this.mounted.add(entry);
        detach = owner.onDispose(() => {
            void entry.dispose();
        });
        // 宿主在收到可用区域时才创建和展示广告。撤销授权时同步清空区域，阻止排队中的展示。
        this.detachPrivacy ??= sdk.privacy?.status.subscribe(() => this.refresh(), sdk.owner);
        return {
            setBottomSpace: (value) => {
                if (cleanup) return;
                top = value !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
                entry.refresh();
            },
            dispose: entry.dispose,
        };
    }

    /** 全屏占用或前后台切换时重算可见性，坏掉的宿主横幅不应阻断全屏流程。 */
    refresh(): void {
        for (const entry of this.mounted) {
            try {
                entry.refresh();
            } catch (error) {
                void entry.dispose();
                console.error('[Forge] Banner refresh failed', error);
            }
        }
    }

    async close(): Promise<number> {
        for (const entry of this.mounted) void entry.dispose();
        await Promise.allSettled(this.cleaning);
        return this.cleanupFailures;
    }
}

/** 只允许配置显式声明的广告位。 */
export function adUnitId(sdk: ChannelSdkSession, placement: string): string {
    const ads = sdk.config.sdk.ads;
    if (!Object.prototype.hasOwnProperty.call(ads, placement) || !ads[placement])
        throw new SdkError('SDK_NOT_CONFIGURED', '广告位未配置：' + placement);
    return ads[placement];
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
