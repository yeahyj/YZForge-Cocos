# 按需使用游戏规则套件

Store 或领域会话直接导入所需的 `@forge/kits/*` 入口。各套件独立运行，可在 Node 中测试，无须注册服务、初始化引擎或挂接全局事件。示例中的常量便于直接试算，正式项目从 Luban 表读取规则。存档、事件来源和展示方式由调用方决定。

| 入口                                                           | 常用接口                                                                               | 适用场景                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------ |
| [`conditions`](../assets/forge/kits/conditions/index.ts)       | `evaluateCondition`                                                                    | 组合开放条件，定位失败项             |
| [`economy`](../assets/forge/kits/economy/index.ts)             | `firstShortfall`、`planExchange`                                                       | 预览多币种资格，同步计算支出与收益   |
| [`inventory`](../assets/forge/kits/inventory/index.ts)         | `Inventory.plan`、`transferTo`                                                         | 堆叠、合成、跨容器移动               |
| [`quests`](../assets/forge/kits/quests/index.ts)               | `Quest.advance`、`status`、`claim`                                                     | 累加或单次最佳目标，保存领奖进度     |
| [`offline`](../assets/forge/kits/offline/index.ts)             | `planOffline`                                                                          | 限时收益、周期余量、时钟倒退         |
| [`random`](../assets/forge/kits/random/index.ts)               | `SeededRandom`、`WeightedTable`                                                        | 可回放的随机序列、洗牌、权重抽样     |
| [`attributes`](../assets/forge/kits/attributes/index.ts)       | `Attribute.set`、`remove`、`inspect`                                                   | 按来源叠加和移除数值修饰器           |
| [`simulation`](../assets/forge/kits/simulation/index.ts)       | `replayTrace`、`DiscreteEventClock`、`WaypointGraph`、`gridRoute`                      | 动作回放、离散事件、路径图、网格寻路 |
| [`state-machine`](../assets/forge/kits/state-machine/index.ts) | `StateMachine`                                                                         | 层级状态切换、异步退出               |
| [`flow`](../assets/forge/kits/flow/index.ts)                   | `runFlow`、`sequence`、`parallel`、`race`                                              | 串行、并行、竞速和取消               |
| [`command`](../assets/forge/kits/command/index.ts)             | `CommandStore`、`CommandHistory`                                                       | 撤销、重做和限制历史长度             |
| [`replay`](../assets/forge/kits/replay/index.ts)               | `recordReplay`、`verifyReplay`、`seekReplay`、`recordReplayAsync`、`verifyReplayAsync` | 确定性回放、逐步校验和快照跳转       |
| [`grid`](../assets/forge/kits/grid/index.ts)                   | `BoardGrid`、`gridRoute`                                                               | 方格与六边形的邻接、距离、连通区域   |
| [`spatial`](../assets/forge/kits/spatial/index.ts)             | `SpatialIndex`                                                                         | 查询圆内的点或最近的点               |

[玩法流程与回放](gameplay-flow.md) 演示如何把状态切换、可取消流程和命令历史放进一局游戏。[棋盘与范围查询](quick-authoring.md#棋盘与范围查询) 给出了邻接、寻路与移动目标的示例。

## 先判断资格，再解释原因

```ts
import { evaluateCondition, type Condition } from '@forge/kits/conditions';

type Rule = 'enabled' | 'unlocked' | 'blocked';
const gate: Condition<Rule> = {
    all: [{ any: [{ rule: 'enabled' }, { rule: 'unlocked' }] }, { not: { rule: 'blocked' } }],
};
const flags = { enabled: false, unlocked: true, blocked: true };
const result = evaluateCondition(gate, (id) => flags[id], 'all');
// result.failures 只有 blocked，path 为 [1, 'not']，expected 为 false。
```

传入读取 Signal 的判定函数即可在 `computed` 中跟踪实际访问过的叶子。默认收集首个失败项。`'all'` 收集全部未通过项，已有成功选项的或分支仍会短路。空 `all` 成立，空 `any` 不成立。使用外部数据构建条件时在加载边界确认树结构有效且无环。

## 在一次收据事务里扣费、发货并标记已领取

下面的函数接收 `TransactionalPersistStore.openLedger<Profile>(...)` 返回的账本。`quest.initial()` 给出新进度，Store 用 `quest.advance(state.progress, 'finish', amount)` 接收已确认的事件。对可能重放的事件，用原始事件 ID 单独做收据防重。

```ts
import type { ReceiptStore } from '@forge/core';
import { planExchange } from '@forge/kits/economy';
import { Inventory, type ItemAmount } from '@forge/kits/inventory';
import { Quest, type QuestState } from '@forge/kits/quests';

const quest = new Quest([{ id: 1, event: 'finish', target: 3 }]);
const bag = new Inventory<number>(12, () => 20);
type Profile = {
    round: number;
    progress: QuestState;
    items: readonly ItemAmount<number>[];
    balances: Record<'a' | 'b', number>;
};

function claim(ledger: ReceiptStore<Profile>, round: number) {
    const costs = [{ currency: 'a', amount: 2 }] as const;
    const rewards = [{ currency: 'b', amount: 5 }] as const;
    const add = [{ item: 7, amount: 1 }];
    return ledger.journal.commitReceipt(ledger, {
        orderId: 'finish/' + round,
        channel: 'quest',
        productId: 'finish',
        payload: { round, costs, rewards, add },
        applyState(state) {
            const progress = quest.claim(state.progress);
            if (state.round !== round || !progress) throw new Error('本轮不可领取');
            const money = planExchange((id) => state.balances[id], costs, rewards);
            if (!money.ok) throw new Error('余额不足');
            const items = bag.plan(state.items, { add });
            if (!items.ok) throw new Error('空间不足');
            const balances = { ...state.balances };
            for (const { currency, after } of money.changes) balances[currency] = after;
            return { ...state, progress, balances, items: items.contents };
        },
    });
}
```

- 在 `openLedger.validateState` 校验轮次、余额，并调用 `quest.validate(value.progress)` 和 `bag.validate(value.items, isKnownItem)`。每种物品只存一行正整数总量。`stackLimit` 要稳定返回该物品每格的正整数上限。
- 展示价格用 `firstShortfall(readBalance, costs)`，它只读取支出涉及的余额。提交时按事务内的最新状态重新计算。`planExchange` 合并重复币种，先按原余额检查所有支出，再计入收益。余额和金额采用非负安全整数最小单位。
- 同一轮次重试复用相同的订单 ID 和载荷。回调同步完成，失败抛错会撤销本次写入。直接返回旧状态仍会提交收据。只有结果为 `committed` 才触发首次发奖表现。重复提交返回 `duplicate`，同一订单载荷冲突会报错。
- `bag.plan(items, { take, add })` 先消耗再放入。`bag.transferTo(items, warehouse, stored, batch)` 接收两个独立容器的快照，成功后将 `source` 与 `destination` 一起写回。失败时 `shortfall` 按物品数量计算。此模型自动合并同种物品，固定格位或逐件耐久度需要独立的实例数据。
- 任务目标用 ID 而非行号保存。`mode: 'sum'` 累加，`'best'` 记录单次最高值，二者都在目标处封顶。新轮次由业务更新 `round` 并用 `quest.initial()` 重置进度。

## 离线计算与随机回放

```ts
import { planOffline } from '@forge/kits/offline';
import { SeededRandom, WeightedTable } from '@forge/kits/random';

const policy = { intervalMs: 60_000, capMs: 3_600_000 };
const checkpoint = { throughMs: 100_000, carryMs: 15_000 };
const plan = planOffline(checkpoint, 205_000, policy);
// 105 秒离线加 15 秒余量得到两个完整周期，next.throughMs 为 205000。

const table = new WeightedTable([
    { value: 1, weight: 3 },
    { value: 2, weight: 1 },
]);
const random = new SeededRandom(42);
const awards = Array.from({ length: plan.periods }, () => table.draw(random));
const next = { checkpoint: plan.next, seed: random.state };
```

时间参数用同一时基的整数毫秒。首次进入时以当前时间建立断点，余量为零。时钟倒退保持原断点，超过上限的时长直接过期。即使未满一个周期，也要保存新的断点和余量。离线收益有价值时由业务提供可信时间。

每个玩法使用独立的 32 位无符号种子。重新构造 `new SeededRandom(saved.seed)` 可继续上次序列。抽样表按声明顺序编译一次，权重为非负整数，总和在 1 到 2³² 之间，零权重不会命中。每次抽样通过二分查找定位。重放时保持配表版本、抽样顺序和算法一致。

在 `applyState` 中从账本读取断点和种子，创建本次专用的随机实例，将收益、`plan.next` 和 `random.state` 一起写回。这样失败重试不会额外消耗随机序列。客户端可预测序列适用于模拟与回放，涉及真实价值的开奖应由可信服务裁决。

## 从指定断点回放动作

用 [`replayTrace`](../assets/forge/kits/simulation/replay.ts) 复现战斗或经营逻辑。把已确认的领域动作按绝对逻辑毫秒记录为 `TraceStep<Action>[]`。记录同一时刻的多个动作时保留原顺序。回放前会检查整段时间序列，倒序、负数或小数时间会抛出 `FORGE_TRACE_TIME`。

```ts
import { replayTrace, type TraceStep } from '@forge/kits/simulation';

type Action = { kind: 'roll' } | { kind: 'scale'; factor: number };
const steps: TraceStep<Action>[] = [
    { atMs: 110, action: { kind: 'roll' } },
    { atMs: 110, action: { kind: 'scale', factor: 2 } },
];
const end = replayTrace(
    { atMs: 100, state: 1, seed: 0 },
    steps,
    (state, action, { deltaMs, random }) => {
        const next = state + deltaMs;
        return action.kind === 'scale' ? next * action.factor : next + random.int(10);
    },
    (snapshot, index) => {
        if (snapshot.state !== [15, 30][index]) throw new Error('状态与基准不同');
    },
);
// end.state 为 30。将 end 与剩下的动作传入下一次 replayTrace 即可继续。
```

动作处理和可选的逐步断言均须同步。用 `frame.deltaMs` 推进计时器，或调用 `clock.step(frame.deltaMs * 1000, consume)` 推进微秒离散时钟。续播时也要恢复业务状态中的待处理事件。随机数只用 `frame.random`，断言函数接收步骤结束时的快照。框架不复制历史，想保留中间快照时请使用不可变状态。`FORGE_TRACE_STEP` 的 `details` 提供本次回放从零开始的 `index`、`atMs`、动作执行前的 `seed`、`action`、失败阶段 `phase` 和原始错误 `cause`。

## 属性计算和引导

```ts
import { Attribute } from '@forge/kits/attributes';

const speed = new Attribute(10, { min: 0, max: 30 });
speed.set('equipment', { flat: 2 });
speed.set('aura', { rate: 0.25, factor: 2 });
// speed.inspect() 提供 base、flat、rate、factor、raw、value。此时 value 为 30。
speed.remove('aura'); // value 恢复到 12。
```

按 `(base + Σflat) × (1 + Σrate) × Πfactor` 计算，最后应用上下限。同一来源再次 `set` 会替换它的全部修饰项。读值复用缓存，Store 负责在变更后发布 Signal。需要计时移除的效果，将计时器和清理逻辑挂到所属 Scope。

引导沿用 [`@forge/runtime` 的 GuideRunner](../assets/forge/runtime/guide.ts)。用 `createPersistGuideStorage(store)` 保存版本化断点，调用 `runner.start(definition, owner)` 并等待返回句柄的 `result`。每步把监听、计时和目标租约挂到 `run({ scope })` 的作用域。引导完成事件可作为任务输入，发奖仍走收据事务。

## 验证

[专项测试](../tests/optional-kits.test.ts)覆盖信号依赖切换、随机回放、库存容量对照、任务恢复和账本重启防重。

```sh
node --import ./tools/forge/register-tests.mjs --test tests/optional-kits.test.ts
```
