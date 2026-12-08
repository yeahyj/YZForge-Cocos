# YZForge-Cocos 框架审查报告

**审查模型**　OpenAI Codex（GPT‑6）\
**审查日期**　2026 年 12 月 7 日\
**审查基线**　`master` 分支，提交 `b7a09c8508def8d3e8059e4ce8a67bab67675611`，Cocos Creator 3.8.8\
**证据来源**　本模型在该提交上的源码审查、Node 故障注入、Cocos Web 实际点击和隔离项目验证。

共复现 **13 个缺陷**，其中 5 个应优先修复。最严重的是一笔已经返回成功的交易会在重启后消失。玩家直接可见的问题包括商店弹窗点击穿透，以及在页面冷加载期间按 Android 返回键会走到退出流程。另有 2 处可量化的性能开销。

## 高优先级缺陷

### 1. 旧事务恢复会覆盖另一笔成功交易

对同一存储后端和命名空间创建两个 `TransactionalPersistStore`。A 提交加 10 的订单，在事务日志落盘后让目标槽写入失败。B 随即提交加 20 的订单并返回成功。A 再次读取时重放了自己的旧日志。重启后余额为 **10**，只剩 A 的收据，B 的成功订单消失。

两个实例共用持久日志键，各自保存待重放的写入。建议让每个后端的同一命名空间共用一个写入协调器，接受新事务前先恢复已落盘的日志。用上述顺序验收时，最终余额应为 30，两笔收据均可查询。[日志重放，storage.ts 第 129 行](assets/forge/core/storage.ts#L129) · [事务提交点，storage.ts 第 175 行](assets/forge/core/storage.ts#L175)

### 2. 不同账本的订单可能共用一个归档键

账本 `events` 的订单 `daily.001` 和账本 `events.daily` 的订单 `001` 都映射到 `receipt.events.daily.001`。将归档阈值设为 1，让第一笔订单归档后，第二个账本首次提交便返回 `duplicate`，余额仍为 **0**。默认阈值 256 会推迟触发时机。

归档键以点号分隔两段，而 `encodeURIComponent` 会保留标识符自身的点号。建议分别编码账本与订单，使用能够唯一还原两个字段的键格式，并在读取时核对收据身份。[归档键，storage-receipts.ts 第 132 行](assets/forge/core/storage-receipts.ts#L132)

### 3. 余额订阅异常会让已到账的交易对外报错

让余额订阅回调在更新时抛错，再调用 `commitReceipt()` 增加 10。调用方收到异常，重新打开账本却能读到余额 **10** 和状态为 `committed` 的收据。如果上层把这次异常当作购买失败，并分配新的订单号重试，就会再次发放。

建议以持久提交点决定交易结果，将提交后的订阅异常交给单独的错误处理入口。回归测试应同时断言接口返回值、重启后的余额和收据状态。[提交完成，storage.ts 第 187 行](assets/forge/core/storage.ts#L187) · [订阅异常传播，signals.ts 第 105 行](assets/forge/core/signals.ts#L105)

### 4. 商店模态弹窗允许点击下层按钮

在当前源码构建的 Cocos Web 版打开商店，点击下层大厅商店按钮露出的边缘，**弹窗数量从 1 变成 2**。同一坐标上，弹窗购买按钮与模态遮罩的命中结果均为 `false`，下层商店按钮为 `true`。

运行时遮罩使用新建节点的 `DEFAULT` 层，实测值为 1073741824。启动场景相机的可见层为 `UI_2D`，值为 33554432。建议让动态窗口层和遮罩继承 UI 根节点的层，并用同一位置的真实点击验证下层按钮收不到事件。[遮罩创建，window-opening.ts 第 203 行](assets/forge/runtime/window-opening.ts#L203) · [节点创建，cocos-bridge.ts 第 217 行](assets/forge/runtime/cocos-bridge.ts#L217) · [相机可见层，Bootstrap.scene 第 197 行](assets/boot/Bootstrap.scene#L197)

### 5. 页面冷加载期间，Android 返回键会触发退出回调

在内存宿主中从大厅打开下一页，让准备任务保持未完成，再触发物理返回键路由。此时栈中只有大厅，路由返回 `exit-confirm`，退出回调执行一次。项目的原生端回调会直接调用 `game.end()`。返回键路由在 Node 中复现，原生退出行为依据启动代码确认。

建议从 `open()` 入口就登记 `preparing` 请求，让返回键可以取消它。验收时应保持大厅可交互，退出回调计数为 0，随后完成的旧加载也不能再把已取消页面挂上去。[窗口入栈，window-opening.ts 第 244 行](assets/forge/runtime/window-opening.ts#L244) · [返回路由，native-events.ts 第 65 行](assets/forge/runtime/native-events.ts#L65) · [原生退出，GameRoot.ts 第 138 行](assets/boot/GameRoot.ts#L138)

## 其他已复现缺陷

| 模块       | 触发条件与实际结果                                                                                                               | 修复与验收要点                                                                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 响应式内核 | `computed` 在输入 1 时抛错，后续输入为 2、3。直接读取结果为 3，观察它的 `effect` 却只见过初值 0。                                | 异常后保留重新通知下游的能力，回归测试应观察到后续有效值。[signals.ts 第 196 行](assets/forge/core/signals.ts#L196)                                                                                     |
| 页面切换   | 打开下一页时，上一页的 `onSuspend()` 抛错。上一页已隐藏，新页已进入节点树却未入栈，`open()` 直接拒绝。                           | 将挂载、挂起和入栈作为一次可回滚的切换。失败后恢复上一页，并销毁新节点。[window-opening.ts 第 355 行](assets/forge/runtime/window-opening.ts#L355)                                                      |
| 弹窗队列   | 队首等待分包时销毁发起方的 Scope，第二个已就绪弹窗仍排队，直到第一个分包加载结束。                                               | 取消后立即结束该请求并推进队列。共享加载可以继续为其他请求服务。[分包等待，第 54 行](assets/forge/runtime/window-opening.ts#L54) · [队列等待，第 94 行](assets/forge/runtime/window-popup-queue.ts#L94) |
| 窗口复用   | 从 `keepOne` 池取出节点，在重新预载期间取消打开。节点已脱离父节点、池为空，销毁 `UIManager` 后节点依然有效。                     | 为出池到重新挂载之间的节点指定所有者，取消或预载失败时负责归池或销毁。[window-opening.ts 第 186 行](assets/forge/runtime/window-opening.ts#L186)                                                        |
| 节点池     | A 提前归还节点，B 借出并挂载同一节点。销毁 A 的 Scope 后，B 正在使用的节点被停用、脱离父节点并再次入池。                         | 让归还动作绑定本次借用，手工归还时注销旧 Scope 的回调。[sprite-slot.ts 第 178 行](assets/forge/runtime/sprite-slot.ts#L178)                                                                             |
| 虚拟列表   | 高度 100 的视口显示 100 行，每行高 10。滚到底后将数据筛成 2 行，内部偏移变为 0，Content 的实际 `y` 仍为 900，两行都在视口外。    | 当数据或视口变化导致偏移被钳制时，同步更新 Content 的坐标。断言模型偏移与节点位置一致。[virtual-list.ts 第 246 行](assets/forge/runtime/virtual-list.ts#L246)                                           |
| Luban 产物 | 将 `crops` 从战斗包改路由到大厅包。隔离项目生成成功，`forge check` 为零诊断，两个包却各留一份 `crops.json`。                     | 记录上一次生成的文件清单，识别旧路由产物。修复后应只在目标包找到该表。[luban.mjs 第 344 行](tools/forge/luban.mjs#L344)                                                                                 |
| 跨包门禁   | 同一条大厅到战斗的类型依赖，`import type` 声明会触发 `FORGE_CROSS_BUNDLE_IMPORT`，内联的 `type T = import('…').T` 却得到零诊断。 | 在依赖收集中处理 TypeScript 的 `ImportTypeNode`，两种合法语法应得到相同的架构诊断。[module-resolution.mjs 第 23 行](tools/forge/module-resolution.mjs#L23)                                              |

## 两项可量化的性能优化

**资源归还时可以消除整张 LRU 表的复制。** 依次获取并归还 1,000 个资源，全部在缓存预算内，淘汰数为 0。由于每次归还都执行 `Array.from(this.idleLru.entries())`，累计复制了 **500,500 个条目**。先判断是否超预算，超出时沿 Map 的插入顺序迭代到满足预算即可。同一负载下，预算内归还应产生零次整表复制。[asset-cache.ts 第 305 行](assets/forge/runtime/asset-cache.ts#L305)

**账本可以只写本次变化，并定期生成快照。** 使用整数余额、短订单号和相同商品连续提交，默认保留 256 笔近期收据。第 1 笔向存储后端的 4 次 `setItem` 合计传入 **1,942 字节**，第 256 笔同为 4 次，合计 **296,338 字节**。计量口径为传入字符串的 UTF-8 字节数。建议将本笔收据和余额变化放入同一次原子提交，按策略合并快照，再复验幂等性与写入中断恢复。[账本快照，storage-receipts.ts 第 282 行](assets/forge/core/storage-receipts.ts#L282) · [事务日志，storage.ts 第 175 行](assets/forge/core/storage.ts#L175)

## 验证记录与修复顺序

- 对该提交执行 `npm run verify`，ESLint、Prettier、Forge 检查、TypeScript 均通过，Node 测试 **14/14** 通过。
- 对已有微信、抖音和 Android APK 产物执行 `release-check`，三项均通过。商店点击穿透另由该提交新构建的 Web 版实际验证。
- 事务与信号使用内存存储后端和故障注入，窗口、节点池与列表使用内存节点宿主，Luban 路由与跨包类型检查使用隔离项目副本。

建议先把前三个账本复现加入自动化验收，再重构写入协调和提交结果。窗口部分按请求建立完整生命周期，统一处理准备、挂载、取消、归池和销毁，同时保留真实 Cocos 点击测试。现有 Store → ViewModel → Binding 三层可以保留。
