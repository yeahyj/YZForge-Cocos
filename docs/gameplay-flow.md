# 可选玩法套件

四个入口可以单独导入，不依赖 Cocos。已有简单的同步状态切换时，可以直接在 Store 里更新 Signal。下面的套件适合需要跨帧清理、回退或验证模拟结果的场景。

| 需求                     | 入口                                                                       | 关键行为                             |
| ------------------------ | -------------------------------------------------------------------------- | ------------------------------------ |
| 在玩法、暂停、结算间切换 | [`@forge/kits/state-machine`](../assets/forge/kits/state-machine/index.ts) | 保留共同父状态，等待异步退出，可取消 |
| 组合加载、等待和竞速     | [`@forge/kits/flow`](../assets/forge/kits/flow/index.ts)                   | 随作用域取消并回收分支               |
| 撤销移动、重做一组编辑   | [`@forge/kits/command`](../assets/forge/kits/command/index.ts)             | 有界的不可变状态历史                 |
| 复现问题、跳到指定动作   | [`@forge/kits/replay`](../assets/forge/kits/replay/index.ts)               | 周期快照、可续用的随机状态和逐步校验 |

## 一局内切换层级状态

把状态机放在领域会话中。注入一局的 `Scope`、模拟时钟和退出时要等待的动作。切换 `playing → paused` 会保留共同父状态 `round`，恢复时自动解除暂停。

```ts
import type { FixedStepClockContract, ScopeContract } from '@forge/contracts';
import { StateMachine } from '@forge/kits/state-machine';

type Phase = 'round' | 'playing' | 'paused' | 'result';

export function createRound(
    owner: ScopeContract,
    clock: FixedStepClockContract,
    finishTurn: (owner: ScopeContract) => Promise<void>,
) {
    return new StateMachine<Phase>(owner, {
        round: { exit: ({ transition }) => finishTurn(transition) },
        playing: { parent: 'round' },
        paused: {
            parent: 'round',
            enter: ({ scope }) => {
                clock.pause(scope);
            },
        },
        result: {},
    });
}
```

- 初始 `current` 为 `null`。先 `await machine.go('playing')` 依次进入父、子状态。此时 `machine.current` 为 `playing`，`machine.is('round')` 也成立。
- `await machine.go('result')` 从最深层向外退出，等 `finishTurn` 完成后释放 `round`，再进入 `result`。切换期间 `busy` 为真，重入会以 `FORGE_STATE_BUSY` 拒绝。
- 状态内的监听和资源使用 `scope`，本次切换中的临时操作使用 `transition`。异步操作返回后用 `transition.commit(...)` 避免迟到写入。调用 `machine.cancel()` 后等待原来的 `go` 返回。到达目标时返回 `completed`，未到达时返回 `cancelled`。
- 退出失败或取消时保留正在退出的状态。进入失败或取消时释放本次尚未生效的状态。已经完成的层级变化仍然生效。钩子抛错会拒绝本次 `go`。
- 需要逐层等待退出时使用 `await machine.go(null)`。销毁外层作用域或调用 `machine.dispose()` 会直接清理全部作用域，跳过异步退出钩子。

## 将步骤组合成可取消的流程

```ts
import type { ScopeContract } from '@forge/contracts';
import { parallel, race, runFlow, sequence, type FlowStep } from '@forge/kits/flow';

export function prepare(
    owner: ScopeContract,
    loadMap: FlowStep<string>,
    loadSeed: FlowStep<number>,
    startButton: FlowStep<'clicked'>,
    countdown: FlowStep<'timeout'>,
) {
    return runFlow(owner, sequence(parallel(loadMap, loadSeed), race(startButton, countdown)));
}
```

`prepare` 返回一个句柄。等待 `handle.result`，成功时 `status` 是 `completed`，`value` 类型为 `[[string, number], 'clicked' | 'timeout']`。单步可以直接写成异步函数。需要把前一步的值交给下一步时，在同一个函数内使用 `await`。

- `sequence` 按顺序执行，共享流程作用域。`parallel` 按传入顺序汇总结果，任一分支失败就取消其余分支。`race` 采用第一个结束的分支，包括失败。
- 每个并发分支有独立的子作用域，整组结束时释放。如果加载的资源需要跨组使用，应由外层玩法或状态作用域持有。
- 任务在下一个微任务开始。提前调用 `handle.cancel()` 或释放 `owner` 时，`result` 返回 `{ status: 'cancelled' }`。任务错误通过 Promise 拒绝传递。
- 已启动的宿主任务可能在取消后继续运行。将停止函数登记到 `scope.onDispose`，用 `scope.commit` 忽略迟到写入。测试或退出时可用 `await owner.whenSettled()` 等待底层任务结束。
- 如果步骤和作用域清理同时失败，`FORGE_FLOW_CLEANUP_FAILED` 在 `details.cause` 保留步骤原始异常，在 `details.cleanup` 保留清理异常。

## 成组撤销与重做

界面要响应状态变化时，可直接使用 `CommandStore`。以下示例中的 `owner` 取当前对局的作用域。

```ts
import { CommandStore } from '@forge/kits/command';

const score = new CommandStore<number, number>(owner, 0, (n, delta) => n + delta);
score.group([1, 2]);
score.undo();
score.redo();
```

`state`、`canUndo` 和 `canRedo` 都是只读信号，同批更新。整组中有命令抛错时保留原状态和重做历史。`reset(initial)` 可以开始新的一局。作用域结束时释放历史，保留最后展示值并忽略后续命令。

在 `TransactionalPersistStore.transaction` 中调用 `CommandStore` 或 `CommandHistory` 时，当前事务能读取暂存结果。事务提交后才发布历史和信号。回调抛错或写入事务日志失败时，撤销游标和重做分支也会回滚。作用域一旦关闭，回滚不会重新启用撤销或重做。

只需要同步历史时，使用下列独立数据结构。

```ts
import { CommandHistory } from '@forge/kits/command';

const moves = new CommandHistory<number, number>(0, (position, delta) => position + delta, 50);
moves.execute(3); // 位置为 3
moves.group([2, -1]); // 两次移动合并成一条历史，位置为 4
moves.undo(); // 回到 3
moves.redo(); // 恢复为 4
```

`state`、`canUndo` 和 `canRedo` 可用于更新操作面板。默认保留最近 100 步。没有更早或更晚的记录时返回当前状态。撤销后执行新的有效命令会丢弃原重做分支。整组抛错或返回原状态时保留原历史。`reset()` 清空历史并保留当前值，传入参数可更换初始状态。状态类型允许 `undefined` 时，`reset(undefined)` 会明确清空当前值。

历史直接保存状态引用。处理函数需要同步返回新值，避免原地修改或执行外部副作用。撤销与重做只移动历史位置。涉及订单、支付、发奖的操作继续走[收据事务](./save-v2.md)。

## 记录、校验与跳转

```ts
import { recordReplay, seekReplay, verifyReplay, type ReplayReducer } from '@forge/kits/replay';

const move: ReplayReducer<number, number> = (position, steps, frame) =>
    position + steps + frame.random.int(3);
const replay = recordReplay(
    { atMs: 0, seed: 42, state: 0 },
    [
        { atMs: 100, action: 1 },
        { atMs: 100, action: 3 },
        { atMs: 250, action: -1 },
    ],
    move,
    2,
);
const final = verifyReplay(replay, move);
const afterTwo = seekReplay(replay, 2, move);
```

- 复用 [`replayTrace`](./optional-kits.md) 的整数毫秒时间线和种子随机数。同一毫秒按数组顺序处理。规则只读取输入、状态和 `frame`，避免直接读取系统时间和全局随机源。
- `recordReplay` 在内存中执行一次规则并生成 `forge-replay-v3` 记录。导入旧版记录会得到 `FORGE_REPLAY_FORMAT`，需要重新录制。可直接传入 [`InputRouter.record`](./input-time.md) 的 `steps`，先确认录制已停止且 `overflow` 为假。需要复现业务决策时记录被玩法接受的领域命令。
- 初始状态、输入和每一步结果都按 JSON 值复制并冻结。支持有限数、字符串、布尔值、`null`、连续数组和普通数据对象。循环引用、稀疏数组、读取器、`undefined` 和 `Map` 会触发 `FORGE_REPLAY_DATA`。规则应返回新值。
- 相同对象出现在两个字段中时，下一步收到两份独立副本。请用稳定 ID 表达同一个实体。对象键按固定顺序读取，整数索引先按数值递增，其余键按字符串排序。需要保留玩家选择顺序时使用数组。存储层重排对象键或调整快照间隔不会改变规则结果。
- JSON 会把负零写为零。输入事件里的 `-0` 会在执行规则前转换为 `0`。初始状态和规则返回的状态若含 `-0` 会抛出 `FORGE_REPLAY_DATA`，请在规则内统一零值，避免读取快照后行为改变。
- 默认每 60 个动作保存一次快照。例中设为 2，跳到第 2 步直接恢复快照。参数 0 表示初始状态，`frame.index` 始终是从 0 开始的全局动作下标。结果包含 `atMs`、`seed` 和 `state`，可继续用作后续记录的起点。
- `verifyReplay` 从头重算每个动作，核对输入、时间、随机状态、结果和周期快照。首次分歧抛出 `FORGE_REPLAY_DIVERGED`，`error.details.index` 是对应动作下标，初始状态异常为 -1。`seekReplay` 只校验最近快照及之后的步骤，导入外部记录时先验证业务字段并完整校验一次。
- 校验使用 32 位校验和，只用于定位差异。每次录制、验证或跳转都将起点和动作分别复制成 JSON 值。即使把上一段快照中的对象同时作为新起点和动作，二者也有独立的引用。规则应保留未变实体，只替换变化部分，方便同一次执行复用冻结的叶子和校验值。只需推进逻辑时可直接使用 `replayTrace`。

## 分批处理长记录

`recordReplayAsync(initial, steps, reduce, { interval: 60, batchSize: 8, owner })` 分批执行规则。`verifyReplayAsync(tape, reduce, { batchSize: 8, owner })` 可用不同批次大小，产生的状态、随机序列和全局动作编号与同步版一致。验证期间保持原记录不变。

默认每 16 个动作通过定时器让出一次主线程。可传 `yieldFrame(completed)` 返回等待下一次绘制的 Promise。`owner` 可直接传入当前 `Scope`。等待下一帧时关闭作用域会以 `FORGE_SCOPE_DISPOSED` 结束任务，即使帧回调随作用域一同移除，`owner.guardAsync` 和 `owner.whenSettled()` 也能正常收尾。准备输入和单次规则仍同步执行，批大小控制动作数量，实际耗时取决于规则和状态规模。

运行 `node --import ./tools/forge/register-tests.mjs --test tests/gameplay-flow.test.ts tests/replay-values.test.ts` 可验证取消、重入、迟到任务、命令历史和快照回放。
