# 游戏输入、固定步模拟与回放

玩法层使用 [InputRouter](../assets/forge/kits/input/index.ts) 和 [FixedStepClock](../assets/forge/core/simulation-clock.ts)。宿主层用 [bindCocosInput](../assets/forge/runtime/cocos-input.ts) 接收 Cocos 事件。普通按钮仍用视图的 `bindClick`，保留窗口输入锁。

## 在玩法视图接入

每局创建一个路由，传入会话的 `scope`。同一动作可绑定多个输入源。示例中键盘空格、单击和手柄南键都能确认。逻辑时钟暂停时也要屏蔽玩法输入，避免暂停界面背后的操作在恢复后生效。

```ts
import { KeyCode } from 'cc';
import type { ScopeContract } from '@forge/contracts';
import { FixedStepClock } from '@forge/core';
import { InputRouter } from '@forge/kits/input';
import { bindCocosInput } from '@forge/runtime/cocos-input';

type Action = 'confirm' | 'move' | 'zoom';

export function connectPlay(
    scope: ScopeContract,
    game: { confirm(): void; move(x: number, y: number): void; zoom(ratio: number): void },
) {
    const clock = new FixedStepClock({ fixedDeltaMs: 20 });
    const router = new InputRouter<Action>(
        scope,
        {
            [`key:${KeyCode.SPACE}`]: 'confirm',
            tap: 'confirm',
            'pad:buttonSouth': 'confirm',
            'pad:leftStick': 'move',
            stick: 'move',
            pinch: 'zoom',
        },
        { stick: { x: 160, y: 160, radius: 90 }, nowMs: () => clock.elapsedSimMs },
    );
    router.on('confirm', ({ phase }) => {
        if (phase === 'trigger' || phase === 'start') game.confirm();
    }, scope);
    router.on('move', ({ x, y }) => game.move(x, y), scope);
    router.on('zoom', ({ phase, value }) => {
        if (phase === 'change') game.zoom(value);
    }, scope);
    bindCocosInput(router, scope);
    return {
        clock,
        router,
        suspend(dialogScope: ScopeContract) {
            router.block(dialogScope);
            clock.pause(dialogScope);
        },
    };
}
```

每帧把 Cocos 的秒数转换成毫秒。执行 `frame.steps` 次逻辑更新，每次推进 `frame.fixedDeltaMs`，使用 `frame.alpha` 在前后两个表现状态间插值。

```ts
const frame = clock.step(dt * 1000);
for (let index = 0; index < frame.steps; index++) {
    game.simulate(frame.fixedDeltaMs);
}
game.render(frame.alpha);
```

- 默认每步 `1000 / 60` 毫秒，每帧最多执行 8 步。以示例的 20 毫秒为例，传入 190 毫秒会执行 8 步、舍弃 1 整步、留下 10 毫秒，插值比例为 0.5。下一帧再经过 10 毫秒就执行一步。监控本帧的 `frame.droppedSteps` 或重置以来的 `clock.droppedSteps`，舍弃的步数不计入模拟时间。
- `clock.pause(owner)` 和 `clock.multiplyTimeScale(0.5, owner)` 都返回可提前解除的函数。暂停可叠加，倍率在 `setTimeScale` 设置的基础上相乘，最终上限为 32。手动暂停、任意作用域暂停或零倍率都会冻结累积与命中停顿。继续推进时先用真实毫秒抵扣 `clock.hitstop(ms)`，再对余下时间应用倍率。
- `clock.reset()` 清空累计时间、步数、命中停顿和手动暂停，保留基础倍率及仍有效的作用域设置。示例将路由时间绑定到模拟时间，重新开局应销毁旧路由并创建新路由，避免时间倒退。

## 动作、优先级与手势

`router.on(name, callback, owner, priority)` 的优先级默认是 0。数值大的先运行，同级按登记顺序运行。回调同步执行。在 `start` 或 `trigger` 返回 `true` 会停止向后分发。`change`、`end` 和 `cancel` 只发给原先收到 `start` 且仍存活的接收者。监听器可以主动解绑，也可以随作用域释放。

| 输入源                                        | 事件与数据                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `key:32`、`mouse:0`、`pad:buttonSouth` 等     | 按下 `start`，松开 `end`。重复按下会被忽略。手柄按键阈值为 0.5                                              |
| `pad:leftStick`、`pad:rightStick`、`pad:dpad` | 离开死区时开始，方向变化时更新，回到死区时结束。默认径向死区为 0.15                                         |
| `stick`                                       | 首个在指定圆内按下的触点独占摇杆，移出圆后继续跟随。输出单位圆内的向量 `x, y` 及长度 `value`，释放时归零    |
| `tap`、`doubleTap`、`hold`                    | 一次性 `trigger`。同时绑定双击才会延迟单击，默认等待 250 毫秒。长按默认 500 毫秒，触发后松手不再单击        |
| `drag`、`swipe`                               | 默认位移达到 8 个 UI 单位开始拖动，传递 UI 坐标。350 毫秒内滑动至少 48 个单位，松手后再以总位移触发 `swipe` |
| `pinch`                                       | 第二根可用触点接管拖动时会先取消拖动。传递两指中心坐标和相对初始距离的缩放比。摇杆仍可同时操作              |

每个动作保留来源 `control` 和设备或触点 `id`。同时支持多人或多个方向源时，按这两个字段区分按住状态，再决定优先使用哪个方向。桌面端 Cocos 为鼠标合成触摸，同一次点击可以同时触发 `mouse:0` 和 `tap`，确认操作通常只绑定一个。

`router.block(owner)` 立即取消连续动作，清除待确认的手势，所有屏蔽方释放后恢复。路由只控制自己的监听器。玩法和菜单分别持有路由时，菜单打开期间只屏蔽玩法路由。切后台或解绑 Cocos 适配器也会取消连续动作。手柄断开仅取消该设备的动作。

其他宿主可直接调用 `button`、`axis`、`pointer` 和 `disconnectGamepad`。若绑定长按或双击，每帧还要调用 `router.update()`，失焦时调用 `router.reset()`。Cocos 适配器按设备订阅，负责逐帧检查和切后台清理。浏览器窗口或画布失焦时也会重置路由，例如玩家按住移动键后切到聊天输入框。若拖动结束回调切换页面并重置路由，同一触点的后续滑动不会传给新页面。

## 从输入记录重放逻辑

`router.record(owner, capacity)` 从调用时刻开始记录映射后的动作，时间单位为相对起点的整数毫秒。同一毫秒内保持原始顺序。默认使用 `performance.now()`，可以像上例一样注入单调的模拟时钟。默认容量为 10000 个动作，超限停止并标记 `overflow`。录制覆盖监听器消费前的动作，若只关心已提交的业务操作，可直接记录[领域动作](./optional-kits.md)。

```ts
import { replayTrace } from '@forge/kits/simulation';

const recording = router.record(scope);
// 对局结束时执行以下步骤。也可由 scope 自动停止录制。
recording.stop();
if (recording.overflow) throw new Error('录制超过容量，无法完整回放');
const result = replayTrace(
    { atMs: 0, seed: 42, state: 0 },
    recording.steps,
    (score, action, frame) => {
        const confirmed = action.name === 'confirm' && (action.phase === 'start' || action.phase === 'trigger');
        return confirmed ? score + frame.random.int(10) : score;
    },
);
```

同一份记录要搭配相同的初始状态、随机种子和规则。连续模拟应先根据 `frame.deltaMs` 推进到动作发生时刻，再处理动作。结束时还有无输入的模拟时长，需要同时保存结束时间并推进余下步数。回放只使用整数毫秒，若每步时长带小数且需要精确定位到逻辑步，请在领域动作中额外记录 `clock.tickCount`。续播时传入上次返回的 `result` 和后续动作，时间沿用原起点。

在 Node 中运行 `node --import ./tools/forge/register-tests.mjs --test tests/input-time.test.ts` 检查跨帧率状态、随机种子及断点回放。打开 Creator 的浏览器预览后，执行 `npm run test:input` 验证键鼠、输入框抢占焦点后恢复按键、长按、多点触摸、模拟浏览器手柄和解绑。手柄硬件及各目标平台的按键映射仍需在对应设备上确认。
