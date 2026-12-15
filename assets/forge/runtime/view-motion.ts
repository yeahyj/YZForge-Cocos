import type { Disposable, QualityTier, ScopeContract } from '../contracts';
import { assertSyncValue, forgeInvariant } from '../core/errors.ts';
import { effect, untracked } from '../core/signals.ts';

/** 数值补间时长按毫秒计算。默认使用先快后慢的三次缓动。 */
export interface MotionOptions {
    /** 默认 220 毫秒，按压反馈默认 85 毫秒。 */
    readonly durationMs?: number;
    /** 把归一化时间转换为插值比例。结束时总是精确应用目标值。 */
    readonly ease?: (fraction: number) => number;
}

/** 每个视图独立控制表现速度。低画质或减少动态效果时直接显示终值。 */
export interface MotionPolicy {
    /** 零为暂停，正数为倍率。 */
    readonly timeScale?: number;
    /** low 时立即完成补间和错峰展示。 */
    readonly qualityTier?: QualityTier;
    /** 用户要求减少动态效果时，跳过插值。 */
    readonly reducedMotion?: boolean;
}

/** dispose 取消后保留当前值，finish 立即应用终值。 */
export interface MotionHandle extends Disposable {
    /** 仍在等待下一帧或处于暂停。 */
    readonly active: boolean;
    /** 同步完成当前动画。已取消或已完成的动画不会再次运行。 */
    finish(): void;
}

/** 按下后缩小到原始尺寸的比例。声音和触感由宿主按用户设置提供。 */
export interface PressOptions extends MotionOptions {
    /** 按压比例，默认 0.94。 */
    readonly scale?: number;
    /** 可接入 AudioEngine。 */
    readonly playSound?: () => void;
    /** 可接入 QualityManager 的合并触觉反馈。 */
    readonly vibrate?: () => void;
}

interface Track extends MotionHandle {
    readonly id: number;
    advance(deltaMs: number): void;
}

const finished: MotionHandle = { active: false, dispose() {}, finish() {} };

/** 视图内的补间共用帧监听，最后一条动画停止即退订。无帧驱动时可手动调用 step。 */
export class ViewMotion {
    private readonly tracks = new Set<Track>();
    private serial = 0;
    private unsubscribe?: () => void;
    private subscribing = false;
    private timeScale = 1;
    private tier: QualityTier = 'high';
    private reduced = false;

    constructor(
        private readonly owner: ScopeContract,
        private readonly subscribeFrame?: (step: (deltaMs: number) => void) => () => void,
    ) {
        owner.onDispose(() => {
            this.tracks.clear();
            this.stopFrames();
        });
    }

    /** 让画质、减弱动效选项或速度跟随信号，订阅随本视图释放。 */
    bindPolicy(source: () => MotionPolicy): void {
        effect(() => {
            if (this.owner.disposed) return;
            const policy = source();
            untracked(() => this.setPolicy(policy));
        }, this.owner);
    }

    /** 只修改指定的策略。速度为零时暂停，降级时连同在途动画一起收尾。 */
    setPolicy(policy: MotionPolicy): void {
        if (this.owner.disposed) return;
        if (policy.timeScale !== undefined) {
            forgeInvariant(
                Number.isFinite(policy.timeScale) && policy.timeScale >= 0,
                'FORGE_MOTION_SCALE',
                'Invalid time scale',
            );
            this.timeScale = policy.timeScale;
        }
        this.tier = policy.qualityTier ?? this.tier;
        this.reduced = policy.reducedMotion ?? this.reduced;
        if (this.skipMotion) this.advanceTracks();
        this.syncFrames();
    }

    private get skipMotion(): boolean {
        return this.reduced || this.tier === 'low';
    }

    /** 推进当前帧开始时已存在的动画。回调中新建的动画从下一帧起推进。 */
    step(deltaMs: number): void {
        const elapsed = deltaMs * this.timeScale;
        if (elapsed > 0 && !this.owner.disposed) this.advanceTracks(elapsed);
    }

    private advanceTracks(elapsed?: number): void {
        const limit = this.serial;
        let failed = false;
        let firstError: unknown;
        for (const track of this.tracks) {
            if (track.id > limit) break;
            try {
                if (elapsed === undefined) track.finish();
                else track.advance(elapsed);
            } catch (error) {
                // 单个目标写入失败不能让同一视图的其他动画丢帧或错过降级收尾。
                if (!failed) firstError = error;
                failed = true;
            }
        }
        if (failed) throw firstError;
    }

    /** 从当前值开始，在之后的帧写入插值。零时长、同值与降级都同步写入一次终值。 */
    tween(from: number, to: number, apply: (value: number) => void, options: MotionOptions = {}): MotionHandle {
        const ease = options.ease ?? easeOut;
        return this.run(from === to ? 0 : (options.durationMs ?? 220), (fraction) => {
            assertSyncValue(apply(fraction === 1 ? to : from + (to - from) * ease(fraction)), 'ViewMotion.tween');
        });
    }

    /** 立即展示第一项，随后按间隔依序展示。跨帧和降级时补齐所有未展示的项。 */
    stagger<T>(items: readonly T[], intervalMs: number, show: (item: T, index: number) => void): MotionHandle {
        if (!items.length || this.owner.disposed) return finished;
        let index = 0;
        return this.run(
            intervalMs * (items.length - 1),
            (fraction, active) => {
                const end = Math.floor((items.length - 1) * fraction + 1e-9);
                while (index <= end && active()) {
                    const current = index++;
                    assertSyncValue(show(items[current], current), 'ViewMotion.stagger');
                }
            },
            true,
        );
    }

    /** 生成按压、松手和重置回调。重复按下不会重放音效，取消或关闭时恢复初始比例。 */
    bindPress(applyScale: (factor: number) => void, options: PressOptions = {}) {
        const timing = { ...options, durationMs: options.durationMs ?? 85 };
        let down = false;
        let factor = 1;
        let animation: MotionHandle = finished;
        const apply = (next: number) => {
            if (factor === next) return;
            factor = next;
            assertSyncValue(applyScale(next), 'ViewMotion.bindPress');
        };
        const reset = () => {
            down = false;
            animation.dispose();
            untracked(() => apply(1));
        };
        this.owner.onDispose(reset);
        return {
            press: () => {
                if (down || this.owner.disposed) return;
                down = true;
                animation.dispose();
                animation = this.tween(factor, options.scale ?? 0.94, apply, timing);
                untracked(() => {
                    if (!this.owner.disposed) assertSyncValue(options.playSound?.(), 'ViewMotion.playSound');
                    if (!this.owner.disposed) assertSyncValue(options.vibrate?.(), 'ViewMotion.vibrate');
                });
            },
            release: () => {
                if (!down || this.owner.disposed) return;
                down = false;
                animation.dispose();
                animation = this.tween(factor, 1, apply, timing);
            },
            reset,
        };
    }

    private run(
        duration: number,
        render: (fraction: number, active: () => boolean) => void,
        showFirst = false,
    ): MotionHandle {
        if (this.owner.disposed) return finished;
        forgeInvariant(Number.isFinite(duration) && duration >= 0, 'FORGE_MOTION_DURATION', 'Invalid motion duration');
        if (this.skipMotion || duration === 0) {
            untracked(() => render(1, () => !this.owner.disposed));
            return finished;
        }
        let elapsed = 0;
        let finishing = false;
        const active = (): boolean => !this.owner.disposed && this.tracks.has(track);
        // 首帧和手动收尾都可能在 effect 内同步执行，复用同一个无追踪绘制回调。
        const draw = () => render(finishing ? 1 : elapsed / duration, active);
        const track: Track = {
            id: ++this.serial,
            get active() {
                return active();
            },
            dispose: () => {
                if (this.tracks.delete(track) && this.tracks.size === 0) this.stopFrames();
            },
            finish: () => {
                if (!active() || finishing) return;
                finishing = true;
                try {
                    untracked(draw);
                } finally {
                    track.dispose();
                }
            },
            advance: (delta) => {
                elapsed += delta;
                if (elapsed >= duration) return track.finish();
                try {
                    untracked(draw);
                } catch (error) {
                    track.dispose();
                    throw error;
                }
            },
        };
        this.tracks.add(track);
        if (showFirst) track.advance(0);
        try {
            this.syncFrames();
        } catch (error) {
            track.dispose();
            throw error;
        }
        return track;
    }

    private stopFrames(): void {
        const off = this.unsubscribe;
        this.unsubscribe = undefined;
        off?.();
    }

    private syncFrames(): void {
        if (!this.timeScale || !this.tracks.size) return this.stopFrames();
        if (this.unsubscribe || this.subscribing || !this.subscribeFrame) return;
        // 部分宿主会在订阅时立即回放一帧，回调有可能关闭窗口或启动新动画。
        this.subscribing = true;
        try {
            this.unsubscribe = this.subscribeFrame((dt) => this.step(dt));
        } finally {
            this.subscribing = false;
        }
        if (!this.timeScale || !this.tracks.size) this.stopFrames();
    }
}

function easeOut(fraction: number): number {
    return 1 - (1 - fraction) ** 3;
}
