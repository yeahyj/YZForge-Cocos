# 玩家、存档槽与导航

`createCocosApp` 提供应用级资源和可选的玩家会话。示例项目可以继续使用全局入口。需要多账号时，在认证完成后把稳定的玩家标识和槽名交给 `switchPlayer`。

| 生命周期 | 入口                                                       | 适用内容                                 |
| -------- | ---------------------------------------------------------- | ---------------------------------------- |
| 应用     | `app.scope`、`app.storage`、`app.registerFeature`          | 设备偏好、时钟、跨登录共享的窗口         |
| 一次登录 | `player.scope`、`player.storage`、`player.registerFeature` | 当前存档的账本、订阅、依赖当前账号的分包 |
| 一局     | `player.startGame()` 返回的 Scope                          | 每局计时器、模拟状态、局内请求           |
| 一个窗口 | `session.scope`、`session.visualScope`                     | 交互、退场和视图资源                     |

## 切换与恢复

```ts
const player = app.switchPlayer('uid-8', 'slot-2');
const round = player.startGame();
const result = await app.ui.open(roundPage, { stage: 7 }, { owner: round });
if (result.status === 'completed') {
    round.commit(() => player.storage.set(progressKey, result.value));
}
```

- `app.player()` 是可跟踪的信号读操作，未登录时返回 `null`。重复选择当前玩家和槽会返回原会话。省略槽名时使用 `default`。标识和槽名均须为非空字符串，`player:` 加两者组成的 JSON 数组最长为 128 个 UTF-16 码元。命名空间会落盘，不要传令牌或密码。
- `player.startGame()` 同步结束上一局。切槽、`app.logout()` 和 `app.restartSession()` 会释放本次登录的作用域、注册和存档句柄。重开当前槽后要重新装配玩家 Store 和玩家分包。应用级入口继续有效。无引擎宿主可调用 `createPlayerSessions(owner, storage, ui)`，每个应用使用一份。
- 切换前先刷出旧槽普通键值。预刷盘失败时切换抛错，原会话保留，可处理故障后重试。如果清理回调又写入了进度且最终刷盘失败，`app.player()` 已为 `null`，原会话及其子存档和账本均拒绝新写入。排除故障后调用 `app.switchPlayer(...)` 或 `app.logout()` 会先重试刷出这些进度。
- 如果事务返回 `FORGE_STORAGE_COMMIT_UNKNOWN`，停止使用旧账本提交订单。恢复存储访问后调用 `app.restartSession()`，或退出后重新登录原槽。框架保留未确认的写前日志，重开对应命名空间时再校验和恢复。重新打开账本，用原订单号核对结果，避免换单号重复发奖。
- 在事务内切换或在切换回调中再次切换会抛出 `FORGE_PLAYER_BUSY`。通过登录入口管理退出，避免自行销毁玩家存储。切换已提交后，`app.player` 订阅回调抛出的异常会单独记录到控制台，调用方仍会收到新会话。
- 捕获发起请求时的 `player` 和 `round`，异步返回时用原作用域的 `commit` 提交。即使切回同一账号，旧回调仍会被丢弃。原生或网络任务需要底层支持才能停止，清理逻辑可以挂在 `onDispose` 上。需要等待已跟踪的任务回收时可使用 `await player.scope.whenSettled()`。
- 账本用 `player.storage.openLedger(schema)` 打开。重登时通过 `ledger.listPending()` 获取当前槽的挂单，核实订单属于本账号且已成功后，再以原订单号调用 `player.storage.commitReceipt`。同一订单重复提交会返回 `duplicate`。全局设置继续保存在 `app.storage`，避免把玩家数据放入全局键。

## 分包注册与账号切换

优先用 `player.registerFeature` 和 `registerViews(ctx, pages)`，把分包作用域原样传入 `ctx.scope`。同一前缀的并发打开共享安装任务。重登时旧批次失效，旧账号迟到的安装不会覆盖新账号的视图。长短前缀只用于选择加载器。

自定义安装器如果在 `await` 后手动注册，使用上下文工厂第二个参数 `views` 的 `register` 方法。直接使用 `registerBundleLoader` 时，加载回调也会收到这个入口。

```ts
player.scope.own(
    app.ui.registerBundleLoader('profile.', async (views) => {
        const descriptor = await loadProfileDescriptor();
        player.scope.own(views.register(descriptor));
    }),
);
```

这里的 `loadProfileDescriptor` 由项目提供。批次内的视图在安装成功后一起发布。撤销、替换加载器或安装失败会阻止未完成批次发布。安装回调同步执行期间也支持 `ui.register`。离开同步回调后，直接调用 `ui.register` 会立即独立注册。已登记视图的生命周期由其注册句柄控制。

## 页面与返回

```ts
const opened = await app.ui.navigate(listPage, { tab: 2 }, { owner: player.scope });
if (opened.status === 'ready') {
    const tab = app.ui.history(listPage)[0]?.params.tab;
    const result = await opened.result;
}
```

`navigate` 在页面完成入场并首次激活时返回 `ready`。挂载过程中被新页覆盖时，恢复后再开始入场。若动画已在挂起期间结束，恢复后直接交付结果，不重复播放。首次激活前关闭、取消或失败会直接返回对应的 `OpenResult`。只关心最终值时可用 `player.open(key, params)` 自动绑定本次登录，或使用 `app.ui.open` 指定任意归属。

`history()` 按栈底到栈顶列出仍存活的页面，传入页面键可得到相应参数类型。参数保留原引用，请视为只读。打开新页会挂起前页。调用 `await app.ui.back()` 按系统返回规则优先处理弹窗，再取消待打开的页面或恢复前页。最后一个根页会保留。恢复时使用原实例及 `onResume`，滚动位置等局部状态可留在视图中。历史仅在内存中保存。

## 外部入口与弹窗序列

```ts
app.ui.registerLink(
    'list',
    listPage,
    (raw) => {
        if (raw !== '0' && raw !== '1') throw Error('Invalid tab');
        return { tab: Number(raw) };
    },
    player.scope,
);
await app.ui.openLink('list', '1');
```

先由宿主拆出路由名和参数。只有精确注册且同步解码通过的入口才会触发懒加载。未知名称和无效参数分别返回 `FORGE_UI_LINK_UNKNOWN`、`FORGE_UI_LINK_INVALID`。注册句柄可以提前撤销入口。所属作用域结束时同时撤销入口、关闭由它打开的页面。权限与登录校验由业务负责。

```ts
import { popupStep } from '@forge/runtime';

const result = await app.ui.sequence([popupStep(tutorial, { step: 1 }), popupStep(summary)], {
    owner: player.scope,
    exclusiveGroup: 'welcome',
    priority: 10,
});
if (result.status === 'completed') {
    const [tutorialResult, summaryResult] = result.value;
}
```

序列与 `enqueuePopup` 共用一个优先级队列。同组已有请求时，新序列返回 `cancelled`。首步开始后，后续步骤优先于新入队的请求。每一步只有 `completed` 才会继续，完成值为 `false` 也算成功。取消、失败或释放归属会停止剩余步骤。直接使用 `open` 的弹窗仍可叠加，序列会等待它关闭。
