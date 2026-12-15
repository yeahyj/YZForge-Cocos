import type {
    CalendarClockContract,
    CalendarRules,
    ClockDriver,
    ReadonlySignal,
    ScopeContract,
    ServerClockSample,
} from '../contracts';
import { dayIndex, dayKey as computeDayKey, nextBoundary, normalizeCalendarRules, validEpoch } from './calendar.ts';
import { forgeInvariant } from './errors.ts';
import { ScopedListeners } from './scope.ts';
import { deferDraftEffect, hasDraftWrites } from './signal-draft.ts';
import { batch, signal } from './signals.ts';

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
    private boundaryRevision = 0;
    private readonly notifiedDayKeys = new Set<string>();
    private readonly dayKeySig;
    private readonly dayListeners = new ScopedListeners<[string, number]>();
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
        this.scheduleNextBoundaryWake(now);
        if (currentIdx === this.observedDayIdx && !hasDraftWrites()) return this.dayKeySig.peek();
        const nextKey = computeDayKey(now, this.rules);
        // 连续校时可能回到同一天，只有最后一次观测的时间戳和日期能一起发布。
        const revision = ++this.boundaryRevision;
        const publish = () => {
            if (this.disposed || revision !== this.boundaryRevision) return;
            const forward = currentIdx > this.observedDayIdx;
            this.observedDayIdx = currentIdx;
            if (!forward || this.notifiedDayKeys.has(nextKey)) return;
            this.notifiedDayKeys.add(nextKey);
            this.dayListeners.emit(nextKey, now);
        };
        const retry = () => {
            // 服务端锚点不随信号回滚。等当前事务退出后再重算，避免在丢弃草稿时触发业务。
            if (revision === this.boundaryRevision && currentIdx !== this.observedDayIdx) {
                this.scheduleNextBoundaryWake(now, true);
            }
        };
        batch(() => {
            this.dayKeySig.set(nextKey);
            if (!deferDraftEffect(publish, retry)) publish();
        });
        return this.dayKeySig.peek();
    }

    /** 订阅进入新游戏日的事件，传入作用域管理订阅，返回值可提前解绑。 */
    onDayChange(listener: (newDayKey: string, observedAtMs: number) => void, scope: ScopeContract): () => void {
        forgeInvariant(!this.disposed, 'FORGE_CALENDAR_DISPOSED', 'CalendarClock is disposed');
        return this.dayListeners.subscribe(listener, scope);
    }

    private scheduleNextBoundaryWake(now: number, retry = false): void {
        this.stopWake();
        if (this.disposed || this.clock.background) return;
        const waitMs = retry ? 1 : Math.max(1, nextBoundary(now, 'day', this.rules) - now);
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
        this.dayListeners.clear();
    }
}
