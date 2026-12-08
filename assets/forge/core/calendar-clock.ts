import type {
    CalendarClockContract,
    CalendarRules,
    ClockDriver,
    ReadonlySignal,
    ScopeContract,
    ServerClockSample,
} from '../contracts';
import { dayIndex, dayKey as computeDayKey, nextBoundary, normalizeCalendarRules, validEpoch } from './calendar';
import { forgeInvariant } from './errors';
import { signal } from './signals';

// 按服务端时间判断游戏日和跨日刷新。

/** 一次校准时同时记录的 UTC、设备和单调时间，用于跨帧或切回前台后估算当前时间。 */
interface CalendarAnchor {
    /** 校准时估算的 UTC 毫秒。 */
    readonly utcMs: number;
    /** 校准时读取的单调毫秒。 */
    readonly monoMs: number;
    /** 校准时所在的时钟世代。 */
    readonly epoch: number;
    /** 当时的设备时间毫秒值，跨世代时用于衔接。 */
    readonly deviceMs: number;
    /** 这次锚点是否直接来自服务器。 */
    readonly fromServer: boolean;
}

/** 用单调时钟和可选的服务端时间样本估算当前 UTC 时间，并发布跨游戏日通知。 */
export class CalendarClock implements CalendarClockContract {
    /** 生效的时区、周起点和每日重置规则。 */
    readonly rules: Required<CalendarRules>;
    private anchor: CalendarAnchor | null = null;
    private lastEstimateMs: number;
    private observedDayIdx: number;
    private readonly notifiedDayKeys = new Set<string>();
    private readonly dayKeySig;
    private readonly dayListeners: Array<{
        scope: ScopeContract;
        listener: (newDayKey: string, observedAtMs: number) => void;
    }> = [];
    private stopWake = () => {};
    private stopState: () => void;
    private disposed = false;

    /** 传入宿主时钟及游戏的日历规则。可在收到服务器时间后调用 syncAnchor。 */
    constructor(
        private readonly clock: ClockDriver,
        rules: CalendarRules = {},
    ) {
        this.rules = normalizeCalendarRules(rules);
        const initialNow = validEpoch(Math.floor(clock.deviceNowMs()));
        this.lastEstimateMs = initialNow;
        this.observedDayIdx = dayIndex(initialNow, this.rules);
        const initialKey = computeDayKey(initialNow, this.rules);
        this.dayKeySig = signal<string>(initialKey);
        this.stopState = clock.onStateChange(() => {
            if (this.disposed) return;
            if (!this.clock.background) {
                this.refreshBoundary();
            } else {
                if (this.anchor) {
                    const utcMs = this.nowMs();
                    this.anchor = {
                        ...this.anchor,
                        utcMs,
                        deviceMs: this.clock.deviceNowMs(),
                        monoMs: this.clock.monotonicMs(),
                    };
                }
                this.stopWake();
            }
        });
        this.scheduleNextBoundaryWake(initialNow);
    }

    /** 按重置规则计算的游戏日期键，读取 dayKey() 可驱动每日资格。 */
    get dayKey(): ReadonlySignal<string> {
        return this.dayKeySig;
    }

    /** 当前时钟世代是否持有有效的服务端锚点。 */
    get anchored(): boolean {
        return this.anchor?.fromServer === true && this.anchor.epoch === this.clock.epoch;
    }

    /** 估算当前 UTC 毫秒。首次校时前读取设备时钟。校时后按单调时间推进，跨时钟世代时按设备经过时间衔接。 */
    nowMs(): number {
        if (this.anchor === null) {
            return validEpoch(Math.floor(this.clock.deviceNowMs()));
        }
        const monoMs = this.clock.monotonicMs();
        if (this.anchor.epoch !== this.clock.epoch) {
            // The monotonic clock may restart on resume. Carry the server offset over elapsed device time.
            const deviceMs = this.clock.deviceNowMs();
            const utcMs = Math.max(this.lastEstimateMs, this.anchor.utcMs + deviceMs - this.anchor.deviceMs);
            this.anchor = { utcMs, deviceMs, monoMs, epoch: this.clock.epoch, fromServer: false };
        }
        const delta = Math.max(0, monoMs - this.anchor.monoMs);
        this.lastEstimateMs = validEpoch(Math.floor(this.anchor.utcMs + delta));
        return this.lastEstimateMs;
    }

    /** 以服务端样本校准时间，并立即检查是否跨越游戏日。 */
    syncAnchor(sample: ServerClockSample): void {
        forgeInvariant(
            Number.isFinite(sample.rttMs) && sample.rttMs >= 0 && sample.rttMs <= 30000,
            'FORGE_INVALID_TIME_SAMPLE',
            'RTT must be within [0, 30000] ms',
        );
        const estimatedUtc = validEpoch(Math.floor(sample.serverUtcMs + sample.rttMs / 2));
        this.anchor = {
            utcMs: estimatedUtc,
            monoMs: this.clock.monotonicMs(),
            epoch: this.clock.epoch,
            deviceMs: this.clock.deviceNowMs(),
            fromServer: true,
        };
        this.lastEstimateMs = estimatedUtc;
        this.refreshBoundary();
    }

    /** 立即重新计算并返回日期键，宿主回到前台时也会触发。 */
    refreshBoundary(): string {
        if (this.disposed) return this.dayKeySig.peek();
        const now = this.nowMs();
        const currentIdx = dayIndex(now, this.rules);
        const nextKey = computeDayKey(now, this.rules);
        const notify = currentIdx > this.observedDayIdx && !this.notifiedDayKeys.has(nextKey);
        this.observedDayIdx = currentIdx;
        if (notify) this.notifiedDayKeys.add(nextKey);
        this.scheduleNextBoundaryWake(now);
        this.dayKeySig.set(nextKey);
        if (notify) {
            const snapshot = this.dayListeners.slice();
            for (let i = 0; i < snapshot.length; i++) {
                const entry = snapshot[i];
                if (!entry.scope.disposed) {
                    entry.listener(nextKey, now);
                }
            }
        }
        return this.dayKeySig.peek();
    }

    /** 订阅进入新游戏日的事件，传入作用域管理订阅，返回值可提前解绑。 */
    onDayChange(listener: (newDayKey: string, observedAtMs: number) => void, scope: ScopeContract): () => void {
        forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot subscribe onDayChange with disposed Scope');
        const entry = { scope, listener };
        this.dayListeners.push(entry);
        const detach = () => {
            const idx = this.dayListeners.indexOf(entry);
            if (idx >= 0) this.dayListeners.splice(idx, 1);
        };
        const unregister = scope.onDispose(detach);
        return () => {
            unregister();
            detach();
        };
    }

    private scheduleNextBoundaryWake(now: number): void {
        this.stopWake();
        if (this.disposed || this.clock.background) return;
        const boundaryMs = nextBoundary(now, 'day', this.rules);
        const waitMs = Math.max(1, boundaryMs - now);
        this.stopWake = this.clock.wake(() => {
            this.refreshBoundary();
        }, waitMs);
    }

    /** 停止时钟状态监听并清理跨日订阅。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.stopWake();
        this.stopState();
        this.dayListeners.length = 0;
    }
}
