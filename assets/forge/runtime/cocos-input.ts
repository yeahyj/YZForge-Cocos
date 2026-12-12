import { Input, Game, input, game, sys, type EventTouch, type EventGamepad } from 'cc';
import type { ScopeContract } from '../contracts';
import { type InputRouter, gamepadAxes, gamepadButtons, type PointerPhase } from '../kits/input/index.ts';
import { onCocosFrame } from './cocos-frame.ts';

/**
 * 把 Cocos 输入转成游戏动作。使用全局输入事件，弹窗等独占期间应调用 router.block(session.scope)。
 * 只需接入一次。解绑、切后台或浏览器失焦时取消所有按住的动作。
 */
export function bindCocosInput<Name extends string>(router: InputRouter<Name>, owner: ScopeContract): () => void {
    const scope = owner.child('cocos-input');
    const events = Input.EventType;
    const controls = Object.keys(router.controls);
    const buttons = gamepadButtons.filter((name) => router.has(`pad:${name}`));
    const axes = gamepadAxes.filter((name) => router.has(`pad:${name}`));
    const reset = () => router.reset();
    const pointer = (phase: PointerPhase) => (event: EventTouch) => {
        // 引擎已将每根变化手指逐次派发，并为鼠标按下、移动和松开合成触控。
        const id = event.getID();
        if (id === null || router.blocked) return;
        const point = event.getUILocation();
        router.pointer(phase, id, point.x, point.y);
    };
    const gamepad = ({ gamepad: pad }: EventGamepad) => {
        if (router.blocked) return;
        if (!pad.connected) return router.disconnectGamepad(pad.deviceId);
        for (const button of buttons) {
            router.button(`pad:${button}`, pad[button].getValue() >= 0.5, pad.deviceId);
        }
        for (const axis of axes) {
            const { x, y } = pad[axis].getValue();
            router.axis(`pad:${axis}`, x, y, pad.deviceId);
        }
    };

    try {
        scope.onDispose(router.onDispose(() => scope.dispose()));
        scope.onDispose(reset);
        // 用独立回调避免误删其他路由的监听。即使后续监听安装失败也能释放已安装的部分。
        if (controls.some((control) => control.startsWith('key:'))) {
            const keyDown = input.on(events.KEY_DOWN, (event) => router.button(`key:${event.keyCode}`, true));
            scope.onDispose(() => input.off(events.KEY_DOWN, keyDown));
            const keyUp = input.on(events.KEY_UP, (event) => router.button(`key:${event.keyCode}`, false));
            scope.onDispose(() => input.off(events.KEY_UP, keyUp));
        }
        if (controls.some((control) => control.startsWith('mouse:'))) {
            const mouseDown = input.on(events.MOUSE_DOWN, (event) => router.button(`mouse:${event.getButton()}`, true));
            scope.onDispose(() => input.off(events.MOUSE_DOWN, mouseDown));
            const mouseUp = input.on(events.MOUSE_UP, (event) => router.button(`mouse:${event.getButton()}`, false));
            scope.onDispose(() => input.off(events.MOUSE_UP, mouseUp));
        }
        if (controls.some((control) => !control.includes(':'))) {
            for (const [type, phase] of [
                [events.TOUCH_START, 'down'],
                [events.TOUCH_MOVE, 'move'],
                [events.TOUCH_END, 'up'],
                [events.TOUCH_CANCEL, 'cancel'],
            ] as const) {
                const handle = pointer(phase);
                input.on(type, handle);
                scope.onDispose(() => input.off(type, handle));
            }
        }
        if (buttons.length || axes.length) {
            input.on(events.GAMEPAD_INPUT, gamepad);
            scope.onDispose(() => input.off(events.GAMEPAD_INPUT, gamepad));
            input.on(events.GAMEPAD_CHANGE, gamepad);
            scope.onDispose(() => input.off(events.GAMEPAD_CHANGE, gamepad));
        }
        game.on(Game.EVENT_HIDE, reset);
        scope.onDispose(() => game.off(Game.EVENT_HIDE, reset));
        if (sys.isBrowser) {
            // 画布把焦点交给输入框时网页仍可见，键盘抬起事件会送到新焦点。
            const canvas = game.canvas;
            canvas?.addEventListener('blur', reset);
            scope.onDispose(() => canvas?.removeEventListener('blur', reset));
            window.addEventListener('blur', reset);
            scope.onDispose(() => window.removeEventListener('blur', reset));
        }
        if (router.has('hold') || router.has('doubleTap')) onCocosFrame('beforeUpdate', () => router.update(), scope);
    } catch (error) {
        scope.dispose();
        throw error;
    }
    return () => scope.dispose();
}
