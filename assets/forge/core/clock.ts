import type { ClockDriver, ReadonlySignal, ScopeContract, SecondTickerContract } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';
import { batch, signal } from './signals';
export { CalendarClock } from './calendar-clock';
export { type FixedStepClockOptions, FixedStepClock } from './simulation-clock';

/** 为业务时钟提供单调计时、设备时间和前后台通知。 */

// 使用前台单调时间安排超时与计时。

export class SystemClockDriver implements ClockDriver {
    private hidden = false;
    private generation = 0;
    private readonly listeners: Array<() => void> = [];
    private readonly readMonotonic: () => number;
    private readonly readDeviceNow: () => number;

    /** 可注入单调毫秒和设备 UTC 毫秒读取器。continuesInBackground 表示单调时间源跨后台仍连续。 */
    constructor(
        /** 单调时间源在应用退到后台后是否仍连续计时，影响前台恢复时的世代判定。 */
        readonly continuesInBackground = false,
        readMonotonic?: () => number,
        readDeviceNow: () => number = Date.now,
    ) {
        this.readDeviceNow = readDeviceNow;
        if (readMonotonic) {
            this.readMonotonic = readMonotonic;
        } else {
            if (
                typeof performance === 'undefined' ||
                typeof performance.now !== 'function' ||
                performance.now === Date.now
            ) {
                throw new ForgeError(
                    'FORGE_MONOTONIC_CLOCK_UNAVAILABLE',
                    'Supply a real monotonic ClockDriver; Date.now is not a monotonic clock',
                );
            }
            this.readMonotonic = performance.now.bind(performance);
        }
        forgeInvariant(
            Number.isFinite(this.readMonotonic()),
            'FORGE_MONOTONIC_CLOCK_INVALID',
            'Monotonic clock source must return finite milliseconds',
        );
    }

    /** 时钟世代编号，跨世代的单调读数不能直接相减。 */
    get epoch(): number {
        return this.generation;
    }

    /** 应用当前是否处于后台。 */
    get background(): boolean {
        return this.hidden;
    }

    /** 设备当前 UTC 时间戳，单位毫秒，用户校时可能改变它。 */
    deviceNowMs(): number {
        return this.readDeviceNow();
    }

    /** 当前时钟世代内的单调毫秒读数，适合测量经过时间。 */
    monotonicMs(): number {
        return this.readMonotonic();
    }

    /** 按给定毫秒延时安排一次唤醒，返回取消函数。长等待可能分段唤醒，回调应按时钟重算剩余时间。 */
    wake(callback: () => void, afterMs: number): () => void {
        const clamped = Math.min(60000, Math.max(0, afterMs));
        const timer = setTimeout(callback, clamped);
        return () => clearTimeout(timer);
    }

    /** 在宿主切到前台或后台时调用，通知等待中的计时器重新计算。 */
    setBackground(hidden: boolean): void {
        if (hidden === this.hidden) return;
        this.hidden = hidden;
        if (!hidden && !this.continuesInBackground) {
            this.generation++;
        }
        const snapshot = this.listeners.slice();
        for (let i = 0; i < snapshot.length; i++) {
            snapshot[i]();
        }
    }

    /** 订阅前后台或时钟世代变化，返回解绑函数。 */
    onStateChange(callback: () => void): () => void {
        this.listeners.push(callback);
        return () => {
            const idx = this.listeners.indexOf(callback);
            if (idx >= 0) this.listeners.splice(idx, 1);
        };
    }
}

/**
 * 在前台累计经过 durationMs 毫秒后调用 callback。返回取消函数，可绑定 scope。后台时间不计入。
 * @param clock 提供单调时间和前后台状态的宿主时钟。
 * @param durationMs 在前台等待的总毫秒数，允许为零。
 * @param callback 到期时执行一次的回调。
 * @param scope 可选。释放时自动取消剩余的等待。
 * @returns 可以提前取消本次等待的函数。
 */
export function foregroundDeadline(
    clock: ClockDriver,
    durationMs: number,
    callback: () => void,
    scope?: ScopeContract,
): () => void {
    forgeInvariant(
        Number.isFinite(durationMs) && durationMs >= 0,
        'FORGE_INVALID_DURATION',
        'durationMs >= 0 required',
    );
    if (scope?.disposed) return () => {};

    let remaining = durationMs;
    let lastMono = clock.monotonicMs();
    let wasHidden = clock.background;
    let lastEpoch = clock.epoch;
    let cancelled = false;
    let stopWake = () => {};
    let stopState = () => {};
    let unregisterScope = () => {};

    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        stopWake();
        stopState();
        unregisterScope();
    };

    const tick = () => {
        if (cancelled) return;
        stopWake();
        const now = clock.monotonicMs();
        if (!wasHidden && lastEpoch === clock.epoch) {
            remaining -= Math.max(0, now - lastMono);
        }
        lastMono = now;
        wasHidden = clock.background;
        lastEpoch = clock.epoch;
        if (remaining <= 0) {
            cancel();
            callback();
        } else if (!clock.background) {
            stopWake = clock.wake(tick, remaining);
        }
    };

    if (scope) {
        unregisterScope = scope.onDispose(cancel);
    }
    stopState = clock.onStateChange(tick);
    tick();
    return cancel;
}

/** 返回一个读取累计前台耗时的函数，单位毫秒。scope 释放后读数固定为最后值。 */
export function createStopwatch(clock: ClockDriver, scope: ScopeContract): () => number {
    let elapsed = 0;
    let lastMono = clock.monotonicMs();
    let lastEpoch = clock.epoch;
    let wasBackground = clock.background;
    let stopped = false;

    const read = (): number => {
        if (stopped) return elapsed;
        const now = clock.monotonicMs();
        if (!wasBackground && lastEpoch === clock.epoch && Number.isFinite(now)) {
            elapsed += Math.max(0, now - lastMono);
        }
        lastMono = now;
        lastEpoch = clock.epoch;
        wasBackground = clock.background;
        return elapsed;
    };

    const offState = clock.onStateChange(read);
    scope.onDispose(() => {
        read();
        stopped = true;
        offState();
    });
    return read;
}

// 多个界面共用整秒计时。

/** 为多个倒计时共享一个整秒唤醒源。使用 subscribe 订阅，回到前台时按实际时钟对齐。 */
export class SecondTicker implements SecondTickerContract {
    private readonly secondSig;
    private readonly subscribers: Array<{
        scope: ScopeContract;
        callback: (nowMs: number, wholeSecond: number) => void;
    }> = [];
    private stopWake: (() => void) | null = null;
    private readonly stopState: () => void;
    private disposed = false;

    /** 传入宿主时钟，可用 readNowMs 选择服务器校准后的时间。 */
    constructor(
        private readonly clock: ClockDriver,
        private readonly readNowMs: () => number = () => clock.deviceNowMs(),
    ) {
        this.secondSig = signal<number>(Math.floor(this.readNowMs() / 1000));
        this.stopState = clock.onStateChange(() => {
            if (this.disposed) return;
            if (this.clock.background) {
                this.clearWake();
            } else if (this.subscribers.length > 0) {
                this.broadcastAndRearm();
            }
        });
    }

    /** 当前 UTC 毫秒数除以 1000 后向下取整的信号。 */
    get second(): ReadonlySignal<number> {
        return this.secondSig;
    }

    /** 当前订阅该定时器的回调数量。 */
    get subscriberCount(): number {
        return this.subscribers.length;
    }

    /** 按整秒回调当前毫秒时间和整秒数。订阅随 scope 解绑，后台或没有订阅者时停止唤醒。 */
    subscribe(callback: (nowMs: number, wholeSecond: number) => void, scope: ScopeContract): () => void {
        forgeInvariant(!this.disposed, 'FORGE_TICKER_DISPOSED', 'SecondTicker is disposed');
        forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot subscribe SecondTicker on disposed Scope');
        const entry = { scope, callback };
        const wasEmpty = this.subscribers.length === 0;
        this.subscribers.push(entry);

        if (wasEmpty && !this.clock.background) {
            const now = this.readNowMs();
            this.secondSig.set(Math.floor(now / 1000));
            this.armNextWholeSecond(now);
        }

        const detach = () => {
            const idx = this.subscribers.indexOf(entry);
            if (idx >= 0) {
                this.subscribers.splice(idx, 1);
            }
            if (this.subscribers.length === 0) {
                this.clearWake();
            }
        };
        const unregister = scope.onDispose(detach);
        return () => {
            unregister();
            detach();
        };
    }

    private clearWake(): void {
        if (this.stopWake !== null) {
            const stop = this.stopWake;
            this.stopWake = null;
            stop();
        }
    }

    private armNextWholeSecond(nowMs: number): void {
        this.clearWake();
        if (this.disposed || this.clock.background || this.subscribers.length === 0) return;
        const remainder = ((nowMs % 1000) + 1000) % 1000;
        const waitMs = remainder === 0 ? 1000 : 1000 - remainder;
        this.stopWake = this.clock.wake(() => {
            this.broadcastAndRearm();
        }, waitMs);
    }

    private broadcastAndRearm(): void {
        this.clearWake();
        if (this.disposed || this.clock.background || this.subscribers.length === 0) return;
        const nowMs = this.readNowMs();
        const wholeSecond = Math.floor(nowMs / 1000);
        batch(() => {
            this.secondSig.set(wholeSecond);
            const snapshot = this.subscribers.slice();
            for (let i = 0; i < snapshot.length; i++) {
                const sub = snapshot[i];
                if (!sub.scope.disposed) {
                    sub.callback(nowMs, wholeSecond);
                }
            }
        });
        this.armNextWholeSecond(this.readNowMs());
    }

    /** 停止唤醒并移除所有订阅。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clearWake();
        this.stopState();
        this.subscribers.length = 0;
    }
}
