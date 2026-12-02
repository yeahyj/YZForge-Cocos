import type {
    AudioEngineContract,
    ClockDriver,
    Disposable,
    PrivacyGateContract,
    ReadonlySignal,
    ScopeContract,
} from '../contracts';
import { foregroundDeadline } from '../core/clock';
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
}

export interface RewardedAdDriver {
    isAvailable(placement: string): boolean;
    loadAndShow(
        placement: string,
        callbacks: {
            onShown: () => void;
            onClosed: (completed: boolean) => void;
            onError: (reason: string) => void;
        },
    ): (() => void | PromiseLike<void>) | void;
}

export interface RewardedAdControllerOptions {
    readonly driver: RewardedAdDriver;
    readonly clock: ClockDriver;
    readonly audio?: AudioEngineContract;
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
                        // An asynchronous abort cannot prove the native presentation has stopped.
                        void Promise.resolve(result).catch(() => {});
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
                if (abortLoading()) finish();
            };
            this.cancelActive = () => {
                settle({ status: 'failed', placement, reason: 'disposed' });
                finish();
                abortLoading();
            };
            if (owner)
                detachOwner = owner.onDispose(() => {
                    if (!shown) timeout({ status: 'failed', placement, reason: 'owner-disposed' });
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
                    onClosed: (completed) => {
                        if (ended) return;
                        if (completed && !settled) this.lastCompletedAtMs = this.opts.clock.monotonicMs();
                        settle({ status: completed ? 'completed' : 'skipped', placement });
                        finish();
                    },
                    onError: (reason) => {
                        if (ended) return;
                        settle({ status: 'failed', placement, reason });
                        finish();
                    },
                });
                if (this.disposed) abortLoading();
                else if (!ended && settled && abortLoading()) finish();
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
