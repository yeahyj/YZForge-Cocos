import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { until, withPreview } from './preview-client.mjs';

const modulePath = (file) => JSON.stringify(new URL('../../assets/forge/' + file + '.ts', import.meta.url).href);

await withPreview({}, async ({ send, evaluate }) => {
    // 引擎在启动时检测触控能力。先开启触控模拟，再让预览页初始化输入设备。
    await send('Page.enable');
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 4 });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__forgeTouchPreview=true' });
    await send('Page.reload');
    await until(
        () =>
            evaluate(
                "window.__forgeTouchPreview && !!window.cc?.director?.getScene() && !!document.querySelector('#GameCanvas')",
            ),
        'Creator input devices',
    );
    const point = await evaluate(`(async()=>{
        const { InputRouter } = await System.import(${modulePath('kits/input/index')});
        const { bindCocosInput } = await System.import(${modulePath('runtime/cocos-input')});
        const { Scope } = await System.import(${modulePath('core/scope')});
        const { KeyCode } = await System.import('cc');
        const owner = new Scope('input-preview');
        const router = new InputRouter(owner, {
            ['key:' + KeyCode.KEY_A]:'alpha',
            'mouse:0':'left', tap:'tap', hold:'hold', pinch:'pinch',
            'pad:buttonSouth':'pad', 'pad:leftStick':'axis'
        }, {holdMs:300});
        window.inputProbe = { owner, off:bindCocosInput(router,owner), rec:router.record(owner) };
        const canvas = document.querySelector('#GameCanvas');
        canvas.focus();
        const rect = canvas.getBoundingClientRect();
        return { x:Math.round(rect.left+rect.width*0.35), y:Math.round(rect.top+rect.height*0.45) };
    })()`);
    const events = () => evaluate('window.inputProbe.rec.steps.map(({action}) => action)');
    const wait = (name, phase) =>
        until(async () => (await events()).some((a) => a.name === name && a.phase === phase), name + ' ' + phase, 5000);
    const key = (type) =>
        send('Input.dispatchKeyEvent', {
            type,
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
        });
    const mouse = (type) => send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    const touch = (type, touchPoints) => send('Input.dispatchTouchEvent', { type, touchPoints });

    // A 在画布上按下，焦点移交给输入框后松开。页面保持可见，不会收到 EVENT_HIDE。
    await key('keyDown');
    await wait('alpha', 'start');
    assert.equal(
        await evaluate(`(()=>{
        const field = inputProbe.field = document.createElement('input');
        field.addEventListener('keyup', (event) => { inputProbe.released = event.code; }, { once: true });
        document.body.appendChild(field);
        field.focus();
        return document.activeElement === field && !document.hidden;
    })()`),
        true,
    );
    await wait('alpha', 'cancel');
    await key('keyUp');
    assert.equal(
        await evaluate(`(()=>{
        const canvas = document.querySelector('#GameCanvas');
        inputProbe.field.remove();
        canvas.focus();
        return document.activeElement === canvas && inputProbe.released === 'KeyA';
    })()`),
        true,
    );
    await key('keyDown');
    await key('keyUp');
    await wait('alpha', 'end');
    await mouse('mousePressed');
    await mouse('mouseReleased');
    await wait('tap', 'trigger');
    await mouse('mousePressed');
    await wait('hold', 'trigger');
    await mouse('mouseReleased');

    const first = { ...point, id: 1 };
    const second = { ...point, x: point.x + 60, id: 2 };
    await touch('touchStart', [first, second]);
    await wait('pinch', 'start');
    await touch('touchMove', [first, { ...second, x: point.x + 120 }]);
    await wait('pinch', 'change');
    await touch('touchEnd', []);
    await wait('pinch', 'end');

    // 仅替换测试页面的浏览器手柄源，连接事件、按键和摇杆仍经过 Cocos 的手柄驱动。
    await evaluate(`(()=>{
        const pad = inputProbe.pad = {
            index:0, connected:true, axes:[0.5,0,0,0],
            buttons:Array.from({length:17},(_,i)=>({value:i===0?1:0,pressed:i===0}))
        };
        navigator.getGamepads=()=>[pad];
        window.dispatchEvent(Object.assign(new Event('gamepadconnected'),{gamepad:pad}));
    })()`);
    await wait('axis', 'start');
    await evaluate(`(()=>{
        navigator.getGamepads=()=>[null];
        const gamepad={...inputProbe.pad,connected:false};
        window.dispatchEvent(Object.assign(new Event('gamepaddisconnected'),{gamepad}));
    })()`);
    await wait('axis', 'cancel');
    const result = await events();
    const phases = (name) => result.filter((a) => a.name === name).map((a) => a.phase);
    assert.deepEqual(phases('alpha'), ['start', 'cancel', 'start', 'end']);
    assert.deepEqual(phases('left'), ['start', 'end', 'start', 'end']);
    assert.deepEqual(phases('tap'), ['trigger']);
    assert.deepEqual(phases('hold'), ['trigger']);
    assert.deepEqual(phases('pad'), ['start', 'cancel']);
    assert.deepEqual(phases('axis'), ['start', 'cancel']);
    assert.ok(result.some((a) => a.name === 'pinch' && a.phase === 'change' && Math.abs(a.value - 2) < 0.05));

    await key('keyDown');
    await until(async () => (await events()).length > result.length, 'key before unbind', 5000);
    await evaluate('window.inputProbe.off()');
    await key('keyUp');
    await key('keyDown');
    await delay(150);
    assert.deepEqual(
        (await events()).slice(result.length).map((a) => [a.name, a.phase]),
        [
            ['alpha', 'start'],
            ['alpha', 'cancel'],
        ],
    );
    await evaluate('window.inputProbe.owner.dispose()');
    console.log(
        'Creator input preview passed (keyboard, focus loss, mouse, tap, hold, pinch, simulated gamepad, unbind).',
    );
});
