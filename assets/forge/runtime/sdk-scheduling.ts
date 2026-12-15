import type { ScopeContract } from '../contracts';
import type { HttpAbortSignal } from './http';
import { SdkError, type BannerHandle } from './sdk-contracts.ts';
import { scopeDisposedError } from './sdk-lifecycle.ts';
import type { ChannelSdkSession } from './channel-sdk-session';

type FullscreenKind = 'rewarded' | 'interstitial' | 'cashier';
type FullscreenPhase = 'loading' | 'showing' | 'cancelling';

interface FullscreenOperation {
    readonly id: number;
    readonly kind: FullscreenKind;
    phase: FullscreenPhase;
}

/** 广告与收银台共用唯一展示位置。业务取消后仍需等宿主真正结束，迟到的展示通知不能占用下一轮。 */
export class SessionFullscreen {
    private sequence = 0;
    private active?: FullscreenOperation;
    constructor(private readonly sdk: ChannelSdkSession) {}

    get busy(): boolean {
        return !!this.active;
    }

    inspect() {
        return Object.freeze(this.active ? { ...this.active } : { id: null, kind: null, phase: 'idle' as const });
    }

    async run<T>(
        kind: FullscreenKind,
        signal: HttpAbortSignal,
        play: (onShown: () => boolean, isLoading: () => boolean) => Promise<T>,
    ): Promise<T> {
        signal.throwIfAborted();
        if (this.active) throw new SdkError('SDK_BUSY', '已有全屏操作正在进行');
        const current: FullscreenOperation = { id: ++this.sequence, kind, phase: 'loading' };
        this.active = current;
        const detach = signal.onAbort(() => {
            current.phase = 'cancelling';
        });
        const isLoading = () => this.active === current && current.phase === 'loading';
        const onShown = () => {
            if (!isLoading()) return false;
            current.phase = 'showing';
            return true;
        };
        try {
            this.sdk.banners.refresh();
            // 同步预留位置，在宿主创建前留出撤销授权或关闭页面的机会。
            await Promise.resolve();
            signal.throwIfAborted();
            const result = await play(onShown, isLoading);
            signal.throwIfAborted();
            return result;
        } finally {
            detach();
            this.active = undefined;
            if (!this.sdk.operations.isClosed) this.sdk.banners.refresh();
        }
    }
}

/** 由会话和挂载方共同拥有横幅。任一方结束都立即停止刷新并追踪宿主清理。 */
export class SessionBanners {
    private readonly mounted = new Set<{ refresh(): void; dispose(): Promise<void> }>();
    private readonly cleaning = new Set<Promise<void>>();
    private cleanupFailures = 0;
    private detachPrivacy?: () => void;
    constructor(private readonly sdk: ChannelSdkSession) {}

    inspect() {
        return Object.freeze({
            mounted: this.mounted.size,
            cleaning: this.cleaning.size,
            failures: this.cleanupFailures,
        });
    }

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
                native.setBottomSpace(
                    sdk.visible && !sdk.fullscreen.busy && sdk.privacy?.consented !== false ? top : null,
                ),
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
