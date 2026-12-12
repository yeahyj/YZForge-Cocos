import { forgeInvariant } from '../../core/errors.ts';

export type Gesture = 'tap' | 'doubleTap' | 'hold' | 'drag' | 'swipe' | 'pinch' | 'stick';
export type PointerPhase = 'down' | 'move' | 'up' | 'cancel';
export type ActionPhase = 'start' | 'change' | 'end' | 'cancel' | 'trigger';

/** 距离和坐标使用同一套 UI 单位。时间为整数毫秒。 */
export interface GestureOptions {
    /** 开始拖动的最小距离，也是点击的最大容差。默认 8。 */
    readonly dragDistance?: number;
    /** 两次点击的最大时间差。仅在绑定 doubleTap 时等待，默认 250。 */
    readonly doubleTapMs?: number;
    /** 原地按住多久触发一次长按，默认 500。 */
    readonly holdMs?: number;
    /** 滑动手势的最小位移与最大时长，默认 48、350。 */
    readonly swipeDistance?: number;
    readonly swipeMs?: number;
    /** 只由在圆内开始的第一根手指操作。离开圆形范围后仍跟随，松手归零。 */
    readonly stick?: { readonly x: number; readonly y: number; readonly radius: number };
}

type Contact = {
    id: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    down: number;
    state: 'waiting' | 'drag' | 'held' | 'pinch' | 'ignored' | 'stick';
};

type GestureSink = (kind: Gesture, phase: ActionPhase, id: number, x: number, y: number, value: number) => void;

/** 一条触点流只归属一个连续手势。双指接管时取消拖动，虚拟摇杆独占自己的手指。 */
export class PointerGestures {
    private readonly points = new Map<number, Contact>();
    private generation = 0;
    private readonly config: Required<Omit<GestureOptions, 'stick'>>;
    private readonly stick?: GestureOptions['stick'];
    private stickId?: number;
    private pair?: { a: Contact; b: Contact; initial: number };
    private tap?: { x: number; y: number; id: number; at: number };

    constructor(
        options: GestureOptions,
        private readonly bound: (kind: Gesture) => boolean,
        private readonly send: GestureSink,
    ) {
        const { dragDistance = 8, holdMs = 500, doubleTapMs = 250, swipeMs = 350, swipeDistance = 48, stick } = options;
        this.config = { dragDistance, holdMs, doubleTapMs, swipeMs, swipeDistance };
        forgeInvariant(
            Object.values(this.config).every((value) => Number.isFinite(value) && value > 0),
            'FORGE_INPUT_GESTURE',
            'Gesture thresholds must be positive and finite',
        );
        if (bound('stick')) {
            forgeInvariant(
                stick &&
                    Number.isFinite(stick.x) &&
                    Number.isFinite(stick.y) &&
                    Number.isFinite(stick.radius) &&
                    stick.radius > 0,
                'FORGE_INPUT_STICK',
                'A virtual stick requires a finite center and positive radius',
            );
            this.stick = { ...stick };
        }
    }

    reset(): void {
        this.generation++;
        this.points.clear();
        this.tap = undefined;
        this.stickId = undefined;
        this.pair = undefined;
    }

    /** 每帧只需唤醒等待单击或长按的触点。 */
    update(now: number): void {
        if (this.tap && now - this.tap.at > this.config.doubleTapMs) this.flushTap();
        if (this.bound('hold')) {
            for (const point of this.points.values()) {
                if (point.state === 'waiting' && now - point.down >= this.config.holdMs) this.hold(point);
            }
        }
    }

    private hold(point: Contact): void {
        point.state = 'held';
        this.send('hold', 'trigger', point.id, point.x, point.y, 1);
    }

    private flushTap(): void {
        const previous = this.tap;
        this.tap = undefined;
        if (previous) this.send('tap', 'trigger', previous.id, previous.x, previous.y, 1);
    }

    private click(point: Contact, now: number): void {
        const { id, x, y } = point;
        if (!this.bound('doubleTap')) return this.send('tap', 'trigger', id, x, y, 1);
        const previous = this.tap;
        if (
            previous &&
            now - previous.at <= this.config.doubleTapMs &&
            Math.hypot(x - previous.x, y - previous.y) <= this.config.dragDistance
        ) {
            this.tap = undefined;
            return this.send('doubleTap', 'trigger', id, x, y, 1);
        }
        this.tap = { id, x, y, at: now };
        if (previous) this.send('tap', 'trigger', previous.id, previous.x, previous.y, 1);
    }

    private press(id: number, x: number, y: number, now: number): void {
        if (this.points.has(id)) return;
        const point: Contact = { id, x, y, down: now, startX: x, startY: y, state: 'waiting' };
        this.points.set(id, point);
        const stick = this.stick;
        if (stick && this.stickId === undefined && Math.hypot(x - stick.x, y - stick.y) <= stick.radius) {
            this.stickId = id;
            point.state = 'stick';
            return this.send('stick', 'start', id, (x - stick.x) / stick.radius, (y - stick.y) / stick.radius, 1);
        }
        if (!this.bound('pinch')) return;
        if (this.pair) {
            point.state = 'ignored';
            return;
        }
        for (const other of this.points.values()) {
            if (other === point || (other.state !== 'waiting' && other.state !== 'drag')) continue;
            const dragging = other.state === 'drag';
            other.state = point.state = 'pinch';
            this.pair = { a: other, b: point, initial: Math.hypot(other.x - x, other.y - y) };
            if (dragging) this.send('drag', 'cancel', other.id, other.x, other.y, 0);
            this.zoom('start');
            return;
        }
    }

    private zoom(phase: ActionPhase): void {
        const pair = this.pair;
        if (!pair) return;
        const { a, b } = pair;
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (!pair.initial) pair.initial = distance;
        if (phase === 'end' || phase === 'cancel') {
            a.state = b.state = 'ignored';
            this.pair = undefined;
        }
        this.send('pinch', phase, a.id, (a.x + b.x) / 2, (a.y + b.y) / 2, pair.initial ? distance / pair.initial : 1);
    }

    pointer(phase: PointerPhase, id: number, x: number, y: number, now: number): void {
        if (phase === 'down') return this.press(id, x, y, now);
        const point = this.points.get(id);
        if (!point) return;
        point.x = x;
        point.y = y;
        const stop = phase !== 'move';
        const ending = phase === 'cancel' ? 'cancel' : 'end';
        if (stop) this.points.delete(id);
        if (point.state === 'ignored' || point.state === 'held') return;
        if (point.state === 'pinch') return this.zoom(stop ? ending : 'change');
        if (point.state === 'stick') {
            if (stop) {
                this.stickId = undefined;
                return this.send('stick', ending, id, 0, 0, 0);
            }
            const { x: cx, y: cy, radius } = this.stick!;
            return this.send('stick', 'change', id, (x - cx) / radius, (y - cy) / radius, 1);
        }
        const dx = x - point.startX;
        const dy = y - point.startY;
        const distance = Math.hypot(dx, dy);
        if (!stop) {
            if (point.state === 'drag') return this.send('drag', 'change', id, x, y, 1);
            if (distance >= this.config.dragDistance) {
                point.state = 'drag';
                this.send('drag', 'start', id, x, y, 1);
            }
            return;
        }
        const elapsed = now - point.down;
        if (point.state === 'drag') {
            const generation = this.generation;
            this.send('drag', ending, id, x, y, 0);
            // 拖动结束回调可能同步切页并重置路由，剩余的滑动只属于旧页面。
            if (generation !== this.generation) return;
        }
        if (phase === 'cancel') return;
        if (distance >= this.config.swipeDistance && elapsed <= this.config.swipeMs) {
            this.send('swipe', 'trigger', id, dx, dy, 1);
        } else if (point.state === 'waiting' && distance < this.config.dragDistance) {
            if (this.bound('hold') && elapsed >= this.config.holdMs) this.hold(point);
            else this.click(point, now);
        }
    }
}
