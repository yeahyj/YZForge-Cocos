import type {
    AudioEngineContract,
    ClockDriver,
    Disposable,
    PrivacyGateContract,
    ReadonlySignal,
    ScopeContract,
} from '../contracts';
import { foregroundDeadline } from '../core/clock';
import type { ChannelSdkSession } from './channel-sdk-session';
import { createSdkAbortController } from './sdk-lifecycle';
import { refreshBanners, trackPhysical } from './sdk-scheduling';
import { Scope } from '../core/scope';
import { signal } from '../core/signals';

// 激励视频按阶段限制重复展示，使用前台时钟处理超时。原生展示真正结束后释放全屏占用与游戏音频暂停。

/** 激励视频的展示阶段，依次可能为空闲、加载、播放或收尾。 */
export type RewardedAdState = 'idle' | 'loading' | 'showing' | 'settling';

/** 一次激励广告请求的最终状态、广告位和可用的完成次数。 */
export interface RewardedAdOutcome {
    /** completed 表示完整观看。其余状态反映跳过、占用、超时、不可用或失败。 */
    readonly status: 'completed' | 'skipped' | 'busy' | 'timeout' | 'unavailable' | 'failed';
    /** 此次请求的逻辑广告位。 */
    readonly placement: string;
    /** 失败或未完成时可用的诊断原因。 */
    readonly reason?: string;
    /** 渠道确认完成的次数，可用来处理连续观看。 */
    readonly completedCount?: number;
}

/** 适配渠道的激励视频加载、展示和物理关闭事件。 */
export interface RewardedAdDriver {
    /** 判断广告位当前是否具备展示能力。 */
    isAvailable(placement: string): boolean;
    /** 等待渠道确认此次展示确实已结束，scope 控制等待的归属。 */
    waitForDismissal(placement: string, scope: ScopeContract): Promise<void>;
    /** 加载并展示广告，开始展示时通知控制器，随后返回观看结果。 */
    loadAndShow(
        placement: string,
        callbacks: {
            onShown: () => void;
            onClosed: (completed: boolean, count?: number) => void;
            onError: (reason: string) => void;
        },
    ): (() => void | PromiseLike<void>) | void;
}

/** 为激励视频配置渠道驱动、时钟、音频暂停与超时。 */
export interface RewardedAdControllerOptions {
    /** 执行实际视频操作的渠道驱动。 */
    readonly driver: RewardedAdDriver;
    /** 用于计时与冷却的时钟。 */
    readonly clock: ClockDriver;
    /** 展示广告时临时暂停游戏音频的入口。 */
    readonly audio?: Pick<AudioEngineContract, 'acquireSuspensionHold'>;
    /** 展示前使用的隐私检查。 */
    readonly privacy?: PrivacyGateContract;
    /** 等待加载的超时，单位毫秒。 */
    readonly loadTimeoutMs?: number;
    /** 等待展示完成的超时，单位毫秒。 */
    readonly showTimeoutMs?: number;
    /** 相邻展示之间的最短冷却时间，单位毫秒。 */
    readonly minCooldownMs?: number;
}

/** 协调单次全屏激励视频、游戏音频暂停与结果确认。 */
export class RewardedAdController implements Disposable {
    private readonly rootScope = new Scope('rewarded-ad-controller');
    private readonly stateSig = signal<RewardedAdState>('idle');
    private readonly loadTimeoutMs: number;
    private readonly showTimeoutMs: number;
    private readonly minCooldownMs: number;
    private lastCompletedAtMs = -Infinity;
    private cancelActive?: () => void;
    private disposed = false;

    /** 传入渠道驱动与时钟，可指定授权、音频与超时。 */
    constructor(private readonly opts: RewardedAdControllerOptions) {
        this.loadTimeoutMs = Math.max(500, opts.loadTimeoutMs ?? 8000);
        this.showTimeoutMs = Math.max(1000, opts.showTimeoutMs ?? 90000);
        this.minCooldownMs = Math.max(0, opts.minCooldownMs ?? 500);
    }

    /** 当前阶段的只读信号，可用来更新广告按钮。 */
    get state(): ReadonlySignal<RewardedAdState> {
        return this.stateSig;
    }

    /** 尝试展示指定广告位并等待结果。按 status 决定是否发奖励，可传入调用方作用域。 */
    show(placement: string, owner?: ScopeContract): Promise<RewardedAdOutcome> {
        if (this.disposed || owner?.disposed) {
            return Promise.resolve({ status: 'failed', placement, reason: 'disposed' });
        }
        if (this.opts.privacy && !this.opts.privacy.consented) {
            return Promise.resolve({ status: 'unavailable', placement, reason: 'privacy-not-consented' });
        }
        // Anti-double-click & anti-rapid-retrigger guard
        if (this.stateSig.peek() !== 'idle') {
            return Promise.resolve({ status: 'busy', placement, reason: `busy:${this.stateSig.peek()}` });
        }
        const now = this.opts.clock.monotonicMs();
        if (now - this.lastCompletedAtMs < this.minCooldownMs) {
            return Promise.resolve({ status: 'busy', placement, reason: 'cooldown' });
        }
        if (!this.opts.driver.isAvailable(placement)) {
            return Promise.resolve({ status: 'unavailable', placement, reason: 'driver-unavailable' });
        }

        const adScope = this.rootScope.child('ad:' + placement);
        return new Promise<RewardedAdOutcome>((resolve) => {
            let ended = false;
            let settled = false;
            let shown = false;
            let started = false;
            let abort: (() => void | PromiseLike<void>) | void;
            let releaseAudio: (() => void) | undefined;
            let detachOwner = () => {};
            let cancelDeadline = () => {};
            const settle = (outcome: RewardedAdOutcome) => {
                if (settled) return;
                settled = true;
                detachOwner();
                resolve(outcome);
            };
            const finish = () => {
                if (ended) return;
                ended = true;
                cancelDeadline();
                this.cancelActive = undefined;
                releaseAudio?.();
                adScope.dispose();
                this.stateSig.set('idle');
            };
            const abortLoading = (): boolean => {
                if (!started) return true;
                if (shown || !abort) return false;
                const cancel = abort;
                abort = undefined;
                try {
                    const result = cancel();
                    if (result !== undefined) {
                        void Promise.resolve(result).then(
                            () => {
                                if (!shown) finish();
                            },
                            () => {},
                        );
                        return false;
                    }
                    return !shown;
                } catch {
                    return false;
                }
            };
            const timeout = (outcome: RewardedAdOutcome) => {
                if (ended || settled) return;
                settle(outcome);
                this.stateSig.set('settling');
                if (abortLoading()) {
                    finish();
                    return;
                }
                void this.opts.driver.waitForDismissal(placement, adScope).then(finish, () => {});
            };
            this.cancelActive = () => {
                settle({ status: 'failed', placement, reason: 'disposed' });
                try {
                    const result = abort?.();
                    if (result) void Promise.resolve(result).catch(() => {});
                    abort = undefined;
                } finally {
                    finish();
                }
            };
            if (owner)
                detachOwner = owner.onDispose(() => {
                    timeout({ status: 'failed', placement, reason: 'owner-disposed' });
                });
            try {
                this.stateSig.set('loading');
                if (ended) return;
                releaseAudio = this.opts.audio?.acquireSuspensionHold('rewarded-ad:' + placement, adScope);
                if (ended) {
                    releaseAudio?.();
                    return;
                }
                cancelDeadline = foregroundDeadline(
                    this.opts.clock,
                    this.loadTimeoutMs,
                    () => timeout({ status: 'timeout', placement, reason: 'load-timeout' }),
                    adScope,
                );
                if (ended) return;
                started = true;
                abort = this.opts.driver.loadAndShow(placement, {
                    onShown: () => {
                        if (ended || shown) return;
                        shown = true;
                        cancelDeadline();
                        if (settled) return;
                        this.stateSig.set('showing');
                        if (ended) return;
                        cancelDeadline = foregroundDeadline(
                            this.opts.clock,
                            this.showTimeoutMs,
                            () => timeout({ status: 'timeout', placement, reason: 'show-timeout' }),
                            adScope,
                        );
                    },
                    onClosed: (completed, count) => {
                        if (ended) return;
                        if (completed && !settled) this.lastCompletedAtMs = this.opts.clock.monotonicMs();
                        settle({
                            status: completed ? 'completed' : 'skipped',
                            placement,
                            completedCount: completed ? (count ?? 1) : 0,
                        });
                        finish();
                    },
                    onError: (reason) => {
                        if (ended) return;
                        settle({ status: 'failed', placement, reason });
                        finish();
                    },
                });
                if (this.disposed) {
                    const result = abort?.();
                    if (result) void Promise.resolve(result).catch(() => {});
                } else if (!ended && settled && abortLoading()) finish();
            } catch (err) {
                settle({ status: 'failed', placement, reason: String(err) });
                finish();
            }
        });
    }

    /** 结束控制器并清理它持有的展示资源。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        try {
            this.cancelActive?.();
        } finally {
            this.rootScope.dispose();
        }
        this.stateSig.set('idle');
    }
}

/** 将渠道会话的激励视频能力包装为带超时、音频暂停和全屏互斥的控制器。 */
export function channelRewardedAds(
    sdk: ChannelSdkSession,
    clock: ClockDriver,
    audio?: AudioEngineContract,
): RewardedAdController {
    let presentation: Promise<void> | undefined;
    return new RewardedAdController({
        clock,
        audio,
        privacy: sdk.privacy,
        driver: {
            isAvailable(placement) {
                return (
                    sdk.phase === 'ready' &&
                    !sdk.videoBusy &&
                    Boolean(sdk.adapter.rewardedVideo) &&
                    Boolean(
                        (Object.prototype.hasOwnProperty.call(sdk.config.sdk.ads, placement) &&
                            sdk.config.sdk.ads[placement]) ||
                        sdk.adapter.simulation,
                    )
                );
            },
            loadAndShow(placement, callbacks) {
                const operation = createSdkAbortController();
                sdk.videoBusy = true;
                refreshBanners(sdk);
                const request = Promise.resolve().then(() =>
                    sdk.adapter.rewardedVideo!(
                        Object.prototype.hasOwnProperty.call(sdk.config.sdk.ads, placement)
                            ? sdk.config.sdk.ads[placement]
                            : '',
                        operation.signal,
                        callbacks.onShown,
                    ),
                );
                const physical = trackPhysical(sdk, request, 'rewarded-video')
                    .then(
                        (result) => {
                            if (result.status === 'unknown') callbacks.onError('Unconfirmed ad completion');
                            else callbacks.onClosed(result.status === 'completed', result.completedCount);
                        },
                        (error) => callbacks.onError(String(error)),
                    )
                    .finally(() => {
                        operation.dispose();
                        sdk.videoBusy = false;
                        presentation = undefined;
                        refreshBanners(sdk);
                    });
                presentation = physical;
                return () => {
                    operation.abort(new Error('Rewarded video dismissed'));
                    return physical;
                };
            },
            waitForDismissal: () => presentation ?? Promise.resolve(),
        },
    });
}
