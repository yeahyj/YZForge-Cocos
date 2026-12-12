import type { ScopeContract } from '../../contracts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from '../../core/errors.ts';
import type { TraceStep } from '../simulation/replay';
import { PointerGestures, type ActionPhase, type Gesture, type GestureOptions, type PointerPhase } from './gestures.ts';

export type { ActionPhase, Gesture, GestureOptions, PointerPhase } from './gestures';

/** 手柄按键与 Cocos 适配器使用相同命名，其他宿主也可以直接投递。 */
export const gamepadButtons = [
    'buttonNorth',
    'buttonSouth',
    'buttonEast',
    'buttonWest',
    'buttonL1',
    'buttonR1',
    'buttonL2',
    'buttonR2',
    'buttonL3',
    'buttonR3',
    'buttonStart',
    'buttonOptions',
    'buttonShare',
] as const;
export const gamepadAxes = ['leftStick', 'rightStick', 'dpad'] as const;

export type ButtonControl = `key:${number}` | `mouse:${number}` | `pad:${(typeof gamepadButtons)[number]}`;
export type AxisControl = `pad:${(typeof gamepadAxes)[number]}`;
export type InputControl = ButtonControl | AxisControl | Gesture;
export type InputBindings<Name extends string> = Readonly<Partial<Record<InputControl, Name>>>;

/** 只记录稳定的动作数据，不保留任何宿主事件对象。 */
export interface InputAction<Name extends string> {
    readonly name: Name;
    readonly control: InputControl;
    readonly phase: ActionPhase;
    /** 多点触控的手指 ID 或手柄设备 ID。 */
    readonly id: number;
    /** 拖动和点击为 UI 坐标，滑动为总位移，摇杆为单位圆向量，缩放为中心坐标。 */
    readonly x: number;
    readonly y: number;
    /** 按键为 0/1，摇杆为向量长度，双指缩放为距离比。 */
    readonly value: number;
}

export interface InputOptions extends GestureOptions {
    /** 单调递增的毫秒时钟，内部取整。需要逻辑时间时传入 () => clock.elapsedSimMs。 */
    readonly nowMs?: () => number;
    /** 实体与虚拟摇杆共享的径向死区，默认 0.15。 */
    readonly deadZone?: number;
}

export interface InputRecording<Name extends string> {
    /** 按输入次序保存相对录制起点的动作，直接交给 replayTrace。 */
    readonly steps: readonly TraceStep<InputAction<Name>>[];
    /** 达到容量后拒绝追加，避免静默丢失开头。 */
    readonly overflow: boolean;
    stop(): void;
}

type Handler<A extends string> = (action: InputAction<A>) => void | boolean;
type Listener<A extends string> = { priority: number; owner: ScopeContract; handler?: Handler<A> };
type Active<A extends string> = { action: InputAction<A>; listeners: Listener<A>[] };

/** 一组逻辑动作与物理输入的映射。玩法和 UI 可各持有一个实例，按作用域屏蔽或销毁。 */
export class InputRouter<Name extends string> {
    private readonly scope: ScopeContract;
    /** 当前映射的不可变快照，供适配器按需订阅设备。 */
    readonly controls: InputBindings<Name>;
    private readonly gestures: PointerGestures;
    private readonly clock: () => number;
    private readonly deadZone: number;
    private readonly listeners = new Map<Name, Listener<Name>[]>();
    private readonly active = new Map<string, Active<Name>>();
    private readonly recorders = new Set<(time: number, action: InputAction<Name>) => void>();
    private lastTime = 0;
    private blocks = 0;
    private resetting = false;

    constructor(owner: ScopeContract, controls: InputBindings<Name>, options: InputOptions = {}) {
        this.clock = options.nowMs ?? (() => performance.now());
        this.deadZone = options.deadZone ?? 0.15;
        forgeInvariant(
            this.deadZone >= 0 && this.deadZone < 1,
            'FORGE_INPUT_DEADZONE',
            'Expected a dead zone in [0, 1)',
        );
        this.controls = Object.freeze({ ...controls });
        this.gestures = new PointerGestures(
            options,
            (kind) => this.has(kind),
            (kind, phase, id, x, y, value) => {
                if (kind === 'stick') this.vector(kind, id, x, y, phase);
                else this.emit(kind, phase, id, x, y, value);
            },
        );
        this.scope = owner.child('input');
        this.scope.onDispose(() => {
            this.gestures.reset();
            this.active.clear();
        });
    }

    get blocked(): boolean {
        return this.scope.disposed || this.blocks > 0 || this.resetting;
    }

    has(control: InputControl): boolean {
        return this.controls[control] !== undefined;
    }

    /** 宿主适配器在路由提前销毁时同步解绑。返回值可撤销这次登记。 */
    onDispose(release: () => void): () => void {
        return this.scope.onDispose(release);
    }

    private sampleTime(): number {
        const time = Math.floor(this.clock());
        forgeInvariant(Number.isSafeInteger(time) && time >= this.lastTime, 'FORGE_INPUT_TIME', 'Invalid input clock');
        this.lastTime = time;
        return time;
    }

    private cleanup(owner: ScopeContract, release: () => void) {
        forgeInvariant(!this.scope.disposed && !owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Input scope is disposed');
        let done = false;
        const stop = () => {
            if (done) return;
            done = true;
            detach();
            unregister();
            release();
        };
        const detach = owner.onDispose(stop);
        const unregister = this.scope.onDispose(stop);
        return stop;
    }

    /** 高优先级先收到动作，同级按注册顺序。开始时返回 true 可独占本次操作，后续变化只给原接收者。 */
    on(name: Name, handler: Handler<Name>, owner: ScopeContract, priority = 0): () => void {
        assertSyncFunction(handler, 'InputRouter.on');
        forgeInvariant(Number.isFinite(priority), 'FORGE_INPUT_PRIORITY', 'Invalid priority');
        const listener = { priority, owner, handler } as Listener<Name>;
        const off = this.cleanup(owner, () => {
            listener.handler = undefined;
            const remaining = this.listeners.get(name)!.filter((item) => item !== listener);
            if (remaining.length) this.listeners.set(name, remaining);
            else this.listeners.delete(name);
        });
        const list = [...(this.listeners.get(name) ?? []), listener];
        list.sort((a, b) => b.priority - a.priority);
        this.listeners.set(name, list);
        return off;
    }

    /** 暂时屏蔽整个路由。首次屏蔽会取消按住的按键、拖拽和摇杆，最后一位屏蔽方离开后恢复。 */
    block(owner: ScopeContract): () => void {
        const off = this.cleanup(owner, () => this.blocks--);
        if (++this.blocks === 1) {
            try {
                this.reset();
            } catch (error) {
                off();
                throw error;
            }
        }
        return off;
    }

    /** 在动作映射之后、监听器消费之前记录。容量默认 10000 个动作，可同时开启多份独立录制。 */
    record(owner: ScopeContract, capacity = 10000): InputRecording<Name> {
        forgeInvariant(Number.isSafeInteger(capacity) && capacity > 0, 'FORGE_INPUT_CAPACITY', 'Invalid capacity');
        const start = this.sampleTime();
        const steps: TraceStep<InputAction<Name>>[] = [];
        let overflow = false;
        const capture = (time: number, action: InputAction<Name>) => {
            if (owner.disposed) return;
            if (steps.length < capacity) steps.push({ atMs: time - start, action });
            else {
                overflow = true;
                stop();
            }
        };
        const stop = this.cleanup(owner, () => this.recorders.delete(capture));
        this.recorders.add(capture);
        return {
            steps,
            get overflow() {
                return overflow;
            },
            stop,
        };
    }

    /** 投递键盘、鼠标或手柄按键。忽略重复按下与没有按下的松开。 */
    button(control: ButtonControl, pressed: boolean, deviceId = 0): void {
        if (this.blocked || !this.has(control)) return;
        this.sampleTime();
        this.emit(control, pressed ? 'start' : 'end', deviceId, 0, 0, Number(pressed));
    }

    /** 投递手柄方向。相同值不会重复发出，回到死区时只发一次 end。 */
    axis(control: AxisControl, x: number, y: number, deviceId = 0): void {
        if (this.blocked || !this.has(control)) return;
        forgeInvariant(Number.isFinite(x) && Number.isFinite(y), 'FORGE_INPUT_AXIS', 'Invalid axis');
        this.sampleTime();
        this.vector(control, deviceId, x, y);
    }

    private vector(control: AxisControl | 'stick', id: number, x: number, y: number, phase?: ActionPhase): void {
        const length = Math.hypot(x, y);
        if (length <= this.deadZone) {
            this.emit(control, phase ?? 'end', id, 0, 0, 0);
            return;
        }
        const value = (Math.min(length, 1) - this.deadZone) / (1 - this.deadZone);
        const direction = value / length;
        this.emit(
            control,
            phase ?? (this.active.has(control + '/' + id) ? 'change' : 'start'),
            id,
            x * direction,
            y * direction,
            value,
        );
    }

    /** 投递一个变化触点。手指按下、移动、抬起或系统中断均使用相同 ID。 */
    pointer(phase: PointerPhase, id: number, x: number, y: number): void {
        if (this.blocked) return;
        forgeInvariant(
            Number.isFinite(x) && Number.isFinite(y) && Number.isSafeInteger(id),
            'FORGE_INPUT_POINTER',
            'Invalid pointer',
        );
        this.gestures.pointer(phase, id, x, y, this.sampleTime());
    }

    /** 没有触点变化时也能触发长按和等待双击的单击。由宿主逐帧调用。 */
    update(): void {
        if (!this.blocked) this.gestures.update(this.sampleTime());
    }

    private emit(control: InputControl, phase: ActionPhase, id: number, x: number, y: number, value: number): void {
        const name = this.controls[control];
        if (name === undefined || this.blocked) return;
        const key = control + '/' + id;
        const previous = this.active.get(key);
        if (phase === 'start' && previous) return;
        if (phase !== 'start' && phase !== 'trigger' && !previous) return;
        if (
            phase === 'change' &&
            previous?.action.x === x &&
            previous.action.y === y &&
            previous.action.value === value
        )
            return;
        const action = Object.freeze({ name, control, phase, id, x, y, value });
        const capture = previous ?? { action, listeners: [] };
        if (phase === 'start') this.active.set(key, capture);
        if (phase === 'end' || phase === 'cancel') this.active.delete(key);
        this.forward(capture, action);
    }

    private forward(capture: Active<Name>, action: InputAction<Name>): void {
        capture.action = action;
        this.recorders.forEach((record) => record(this.lastTime, action));
        const starting = action.phase === 'start' || action.phase === 'trigger';
        const listeners = starting ? this.listeners.get(action.name) : capture.listeners;
        if (!listeners) return;
        let failure: { error: unknown } | undefined;
        for (const item of listeners) {
            // 回调可能同步打开模态层或投递新输入。不能把已取消操作的旧值交给后续监听器。
            if ((starting || action.phase === 'change') && (this.blocked || capture.action !== action)) break;
            if (!item.handler || item.owner.disposed) continue;
            if (action.phase === 'start') capture.listeners.push(item);
            try {
                if (assertSyncValue(item.handler(action), 'InputRouter.on') === true && starting) break;
            } catch (error) {
                failure ??= { error };
            }
        }
        if (failure) throw failure.error;
    }

    /** 设备断连只取消该手柄的操作，不影响其他手柄和触点。 */
    disconnectGamepad(deviceId: number): void {
        if (this.blocked) return;
        this.cancel((event) => event.id === deviceId && event.control.startsWith('pad:'));
    }

    /** 切后台或丢失焦点时取消连续动作，清空尚未完成的手势。 */
    reset(): void {
        if (this.scope.disposed) return;
        this.gestures.reset();
        this.cancel(() => true);
    }

    private cancel(match: (event: InputAction<Name>) => boolean): void {
        if (!this.active.size) return;
        // 手柄断开回调可能打开全局遮罩。仍需取消其他设备，并在最外层完成后再接收输入。
        const nested = this.resetting;
        this.resetting = true;
        let failure: { error: unknown } | undefined;
        try {
            if (!nested) this.sampleTime();
            for (const [key, entry] of this.active) {
                if (!match(entry.action)) continue;
                this.active.delete(key);
                const action = Object.freeze({ ...entry.action, phase: 'cancel' as const, x: 0, y: 0, value: 0 });
                try {
                    this.forward(entry, action);
                } catch (error) {
                    failure ??= { error };
                }
            }
        } finally {
            this.resetting = nested;
        }
        if (failure) throw failure.error;
    }

    /** 提前释放路由，所有监听、录制和手势均随之解除。 */
    dispose(): void {
        this.scope.dispose();
    }
}
