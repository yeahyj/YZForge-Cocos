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

/* ============================================================================
 * 1. RewardedAdController
 *    - Anti-double-click state machine (`idle` | `loading` | `showing` | `settling`)
 *    - Foreground-clock timeout fallback (`loadTimeoutMs` / `showTimeoutMs`)
 *    - Quarantines late native callbacks after timeout so ads never double-grant or overlap
 *    - Automatically suspends/resumes `AudioEngine` via `acquireSuspensionHold`
 * ========================================================================== */

export type RewardedAdState = 'idle' | 'loading' | 'showing' | 'settling';

export interface RewardedAdOutcome {
    readonly status: 'completed' | 'skipped' | 'busy' | 'timeout' | 'unavailable' | 'failed';
    readonly placement: string;
    readonly reason?: string;
    readonly completedCount?: number;
}

export interface RewardedAdDriver {
    isAvailable(placement: string): boolean;
    /** Resolves after the SDK confirms that this presentation has ended. */
    waitForDismissal(placement: string, scope: ScopeContract): Promise<void>;
    loadAndShow(
        placement: string,
        callbacks: {
            onShown: () => void;
            onClosed: (completed: boolean, count?: number) => void;
            onError: (reason: string) => void;
        },
    ): (() => void | PromiseLike<void>) | void;
}

export interface RewardedAdControllerOptions {
    readonly driver: RewardedAdDriver;
    readonly clock: ClockDriver;
    readonly audio?: Pick<AudioEngineContract, 'acquireSuspensionHold'>;
    readonly privacy?: PrivacyGateContract;
    readonly loadTimeoutMs?: number;
    readonly showTimeoutMs?: number;
    readonly minCooldownMs?: number;
}

export class RewardedAdController implements Disposable {
    private readonly rootScope = new Scope('rewarded-ad-controller');
    private readonly stateSig = signal<RewardedAdState>('idle');
    private readonly loadTimeoutMs: number;
    private readonly showTimeoutMs: number;
    private readonly minCooldownMs: number;
    private lastCompletedAtMs = -Infinity;
    private cancelActive?: () => void;
    private disposed = false;

    constructor(private readonly opts: RewardedAdControllerOptions) {
        this.loadTimeoutMs = Math.max(500, opts.loadTimeoutMs ?? 8000);
        this.showTimeoutMs = Math.max(1000, opts.showTimeoutMs ?? 90000);
        this.minCooldownMs = Math.max(0, opts.minCooldownMs ?? 500);
    }

    get state(): ReadonlySignal<RewardedAdState> {
        return this.stateSig;
    }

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

/** Binds the same foreground controller to channel inventory and the SDK's shared fullscreen lock. */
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
