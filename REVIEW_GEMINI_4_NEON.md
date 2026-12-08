# YZForge-Cocos 框架深度审查报告

- **审查模型**：Gemini 4 Neon（高强度推理模式）
- **审查日期**：2026-12-07
- **审查范围**：`assets/forge/`（`@forge/core`、`@forge/runtime`、`@forge/kits/simulation`）、`assets/boot/`、`assets/code/` 脚手架切片、`tools/forge/`、`extensions/forge-release/`、`project-settings/`、`settings/`、`tests/`
- **审查前提**：不考虑向后兼容问题，不考虑重构成本，仅基于当前代码仓库独立审查（未参考任何其他审查结论）。

---

## 一、总体诊断与基线现状

基线门禁 `npm run verify`（`eslint`、`prettier --check`、`forge check`、`tsc --noEmit`、`node --test`）当前全部通过，但逐行通读全部框架与工具源码后，暴露出四个核心系统性问题：

1. **测试覆盖极度稀疏且测试代码脱离类型检查**
   - 整个框架 120+ 个核心/运行时/工具链源文件，[`tests/`](tests/forge-core.test.ts) 中仅有 **14 个单元测试**。`UIManager`、`AssetCache`、`AudioEngine`、`VirtualList`、`Guide`、`HttpClient`、`IapRecoveryMachine`、`RewardedAdController`、`ChannelSdkSession`、`QualityManager`、`SafeWidget`、`HotUpdateValidator`、`PrivacyGate`、`WaypointGraph`、`SimulationClock` 等核心模块的单测覆盖率均为 **0%**。
   - [`tsconfig.json`](tsconfig.json#L26) 将 `tests` 排除在外，[`eslint.config.mjs`](eslint.config.mjs#L62) 的类型感知检查仅覆盖 `assets/**/*.ts`，测试代码从未经过 `tsc` 严格类型校验。
2. **极高比例的未接线冗余代码与历史项目残留污染**
   - 平台/SDK/商业化子系统（28 个文件、6,594 行）中，实际接入 [`GameRoot.ts`](assets/boot/GameRoot.ts) 的仅 `AndroidBackRouter`（~75 行，占比约 1.1%），其余 98.9% 处于未接线、无单测状态，且并存两套互不连通的广告/支付抽象（`pal-commercial` vs `pal-channel-sdk`）。
   - 多处上个业务项目的硬编码残留直接留在通用框架层（违反 `AGENTS.md` 第一条铁律）：
     - [`assets/forge/runtime/minigame-adapter.ts`](assets/forge/runtime/minigame-adapter.ts#L67-L71)：硬编码分享默认标题与抖音录屏话题 `'咔嗞饼干'`。
     - [`tools/forge/channels/migu-android.cjs`](tools/forge/channels/migu-android.cjs#L28-L39)：硬编码 `'com.zhiqu.hotel.MiguService'` 与不存在的 `platforms/migu/android`。
     - [`tools/forge/game-bindings.mjs`](tools/forge/game-bindings.mjs#L75) 及 [`L184`](tools/forge/game-bindings.mjs#L184)：硬编码不存在的 `lobbyNode`、`lobbyText`、`LobbyViewBase`、`BattleViewBase`。
3. **框架自身违反 `AGENTS.md` 的架构原则**
   - `AGENTS.md` 明确禁止无状态透传壳与 `import * as` 过程式函数袋，但框架自身的 [`ui-manager.ts`](assets/forge/runtime/ui-manager.ts#L16-L20)（`WindowStackState` + 5 个 `window-*.ts` 过程包）和 [`pal-channel-sdk.ts`](assets/forge/runtime/pal-channel-sdk.ts) / [`channel-sdk-session.ts`](assets/forge/runtime/channel-sdk-session.ts#L24-L26)（纯转发壳 `GameSdk` + 3 个 `sdk-*.ts` 过程包）正是为了规避 500 行文件上限而拆出的典型过程式碎文件。
   - 仓库内同时存在**三套视图/节点绑定体系**（`view-bindings.json` → `ForgeView`、`prefab-parser.mjs` → `ForgeBoundView`、`node-bindings.mjs` → `defineNodeBinding`）外加未启用的 1,500+ 行 `ui-blueprints` 管线。
   - `AGENTS.md` 与 [`project-settings/view-roles.json`](project-settings/view-roles.json) 强制登记的 `forgeMaskHost` 与 `forgeContent` 两个 `@property` 槽位，经全局检索在运行时**从未被任何代码读取**（仅在 [`cocos-bridge.ts`](assets/forge/runtime/cocos-bridge.ts#L99-L103) 声明）。
4. **“Node 内存 Mock 掩盖 Cocos Creator 3.8 真实语义”**
   - 过度抽象的 35 方法 `NodeHostAdapter` + `MockRuntimeNode` 在关键引擎行为上与 Cocos Creator 3.8.8 **语义相反**（典型如 `BlockInputEvents` 拦截方向、Canvas 相机 `Layers.Enum.UI_2D` 可见性、全局 `RichText` 节点池复用），并且把 260+ 行测试专用 `MockRuntimeNode` 代码直接导进了 `@forge/runtime` 生产主包。

---

## 二、P0 级严重 Bug（生产失效 / 真金白银掉单 / 死锁 / 安全漏洞）

> 以下 20 项缺陷均已逐行核验源码；涉及核心响应式、事务回滚与模拟时钟的 3 项已在本仓库 Node 环境中实测复现。

### 2.1 `@forge/core` 与 `@forge/kits/simulation`

#### C1. 事务回滚仍虚假触发全部 `effect` 与 `subscribe`，且可能吞掉原始事务异常（已实测复现）

- **位置**：[`assets/forge/core/signal-rollback.ts`](assets/forge/core/signal-rollback.ts#L8-L27)、[`assets/forge/core/signals.ts`](assets/forge/core/signals.ts#L138-L154) & [`L469-L482`](assets/forge/core/signals.ts#L469-L482)、[`assets/forge/core/storage.ts`](assets/forge/core/storage.ts#L162-L188)
- **根因**：`TransactionalPersistStore.transaction()` 用 `batch()` 包裹 `withSignalRollback()`。事务内调用 `s.set(newVal)` 时，`sNode.version` 从 `0 -> 1` 且下游 `effect` 进入 `queuedEffects`；事务抛错回滚时，`restore()` 调用 `sNode.write(oldVal)`，把 `sNode.version` **再次递增为 `2`** 并二次标脏。随后外层 `batch()` 的 `finally` 无条件调用 `flushEffects()`：
  - 所有依赖该 Signal 的 `effect`（状态为 `STATE_DIRTY`）和 `s.subscribe()`（`v(2) !== lastVersion(0)`）**全部误触发**；
  - 若任意误触发的 `effect` 抛出异常，会在 `finally` 中直接覆盖并吞掉原始事务异常；
  - 直接违背 [`storage.ts:47`](assets/forge/core/storage.ts#L47) 的契约承诺（“未提交的信号变更在订阅者运行前回滚”）。
- **实测结果**：`tx.transaction(() => { s.set(20); throw new Error('abort'); })` 后输出 `{ subCalls: 1, fxCalls: 1, val: 10 }`。
- **修复**：移除全局可变 `signal-rollback.ts`，改为事务 WAL 落盘成功后再在 `batch()` 中提交 Signal 变更；若保留回滚语义，须直接恢复 `{ value, version }` 而不递增版本号，且 `batch()` 中 `flushEffects()` 异常不得掩盖主体已抛出的异常。

#### C2. `computed` 抛错一次后永久冻结所有下游 `effect`，上游恢复也不再触发（已实测复现）

- **位置**：[`assets/forge/core/signals.ts`](assets/forge/core/signals.ts#L195-L243)
- **根因**：`computed` 求值抛错时 `this.state` 留在 `STATE_DIRTY`（`2`），下游 `effect.state` 留在 `STATE_MAYBE_DIRTY`。此后上游信号恢复合法值，`ComputedNode.notify(STATE_DIRTY)` 命中 `if (this.state >= incomingState) return`（`2 >= 2`）直接短路，永不再向下游传播脏标记。同时 `read()` 先 `refresh()` 后 `linkProducerToConsumer()`，若 `effect` 用 `try/catch` 捕获首次异常，连订阅边都不会建立。
- **实测结果**：`a.set(0)` 触发 `computed` 抛错被捕获后，再调用 `a.set(2)`，下游观察记录停在 `[2]`，未更新为 `[2, 4]`。
- **修复**：参照现代 Signal 语义在 `ComputedNode` 上缓存错误（`hasError / lastError`），异常时递增 `version` 并将 `state` 置回 `STATE_CLEAN`、`checkedAt = writeVersion`；在 `read()` 中先建立依赖边再重抛 `lastError`。

#### C3. `CalendarClock` 切后台返回后时间永久冻结，午夜前触发 1000Hz 死循环耗电

- **位置**：[`assets/forge/core/calendar-clock.ts`](assets/forge/core/calendar-clock.ts#L69-L79) & [`L146-L155`](assets/forge/core/calendar-clock.ts#L146-L155)、[`assets/forge/core/clock.ts`](assets/forge/core/clock.ts#L76-L86)
- **根因**：`SystemClockDriver` 默认 `continuesInBackground = false`，每次切后台返回都会递增 `clock.epoch`。`CalendarClock.nowMs()` 遇到 `this.anchor.epoch !== this.clock.epoch` 时直接返回冻结值 `this.lastEstimateMs`，直到外部重新 `syncAnchor()`。离线或重连失败时跨天永不触发；更致命的是若冻结在午夜前（如 `23:59:59.999`），返回前台后 `scheduleNextBoundaryWake()` 算出 `waitMs = 1`，每次唤醒 `nowMs()` 依然返回同一冻结时间，形成永久 `setTimeout(..., 1)` CPU 死循环。
- **修复**：`epoch` 变化后标记 `anchored = false`，时间推进退化为基于恢复时刻单调增量或 `Math.max(lastEstimateMs, deviceNowMs)`，且禁止在时间未前进时重复调度 1ms 唤醒。

#### C4. `TransactionalPersistStore` WAL 落盘后 `finishCommit()` 失败导致脑裂并锁死所有读操作

- **位置**：[`assets/forge/core/storage.ts`](assets/forge/core/storage.ts#L169-L188) & [`L228-L231`](assets/forge/core/storage.ts#L228-L231)
- **根因**：`writeJournal()` 成功（事务已持久化）并退出 `withSignalRollback` 后，若 `finishCommit()` 写目标槽位触发磁盘配额异常，异常直接抛给调用方使其误判为交易失败，但内存 Signal、`ReceiptStore` 与磁盘 `@wal` 均处于已提交状态。此后任何 `get()`/`read()`/`getItem()`/`pendingCount` 都会先调 `finishCommit()`，连只读查询也全部崩溃。此外事务回滚时未清理 `reserveStage()` 提前写入的 `'[]'` 垃圾 `@wal` 键。
- **修复**：WAL 落盘即视作提交成功，不将重放 I/O 错报为事务中止；读路径优先叠加 `this.pending` 内存视图，不强依赖同步写盘重放；事务中止在 `catch` 中删除保留的 `@wal`。

#### C5. `WaypointGraph.route()` 使用无记忆化指数级 $O(N!)$ DFS，小型图或不可达节点直接崩溃

- **位置**：[`assets/forge/kits/simulation/waypoint-graph.ts`](assets/forge/kits/simulation/waypoint-graph.ts#L40-L76)
- **根因**：`visit(node, distance)` 仅记录当前栈 `active`，没有按节点记录最优距离 `bestDistance` 进行剪枝。在约 25 节点的连通网格上，或目标不可达（`minimum` 保持 `Infinity`）时，DFS 穷举所有简单路径直至撞破 100,000 次上限抛出 `FORGE_WAYPOINT_COMPLEXITY`；且不可达结果不写入 `this.routes` 缓存，每次查询重复爆炸。
- **修复**：替换为标准最小堆 Dijkstra / A\*（$O((V + E)\log V)$），构造期预计算边权并缓存不可达结果。

#### C6. `SimulationClock.advance()` 浮点舍入 bug 导致合法 `advance(0)` 直接崩溃（已实测复现）

- **位置**：[`assets/forge/kits/simulation/clock.ts`](assets/forge/kits/simulation/clock.ts#L21-L36) & [`L73-L91`](assets/forge/kits/simulation/clock.ts#L73-L91)
- **根因**：`const exact = seconds * 1_000_000 + this.fractionUs; const whole = Math.floor(exact + 1e-7); this.fractionUs = exact - whole;` 当 `exact` 较大（Float64 ULP $> 10^{-7}$）时，`fractionUs` 会变成小于 `-1e-7` 的负数，下次调用 `advance(0)` 得到 `whole = -1`，传入 `step(-1)` 抛出 `FORGE_SIMULATION_DELTA`。同时 `clear()` 忘记清空 `this.offsets`；`nowFor(group)` 返回分组时间而 `scheduleAt()` 校验全局 `timeUs`，暂停后按分组时间调度直接抛错；未对 `consume` 校验 `assertSyncFunction`。
- **实测结果**：`sc.advance(999.9999999999999, () => true); sc.advance(0, () => true);` 抛出 `FORGE_SIMULATION_DELTA`。
- **修复**：保证 `fractionUs` 严格落在 `[0, 1)` 且在 `step()` 成功后更新；`clear()` 清空 `offsets`；提供分组相对延迟调度 `scheduleAfter(delayUs, ...)`。

---

### 2.2 `@forge/runtime` — UI、渲染与资源层

#### R1. `BlockInputEvents` 语义在 Mock 与 Cocos 3.8 真机上完全颠倒

- **位置**：[`assets/forge/runtime/cocos-bridge.ts`](assets/forge/runtime/cocos-bridge.ts#L279-L284)、[`assets/forge/runtime/node-host.ts`](assets/forge/runtime/node-host.ts#L191-L196)、[`assets/forge/runtime/window-opening.ts`](assets/forge/runtime/window-opening.ts#L210) & [`L292`](assets/forge/runtime/window-opening.ts#L292)、[`assets/forge/runtime/window-closing.ts`](assets/forge/runtime/window-closing.ts#L190)
- **根因**：`MockRuntimeNode` 把 `inputBlocked` 实现为“拦截整棵子树点击”，但 Cocos Creator 3.8 的 `BlockInputEvents` 是挂在节点自身的触摸冒泡阻断器，**只拦住下层兄弟节点，完全拦不住自身子控件**。
- **后果**：
  1. 进出场过渡及关闭阶段，`viewNode` 内部的 `ScrollView`/`Toggle`/原生 `Button` 依然可点可滑；
  2. 进入 `active` 后执行 `setInputBlocked(viewNode, false)` 会**把预制体根节点上美术挂好的 `BlockInputEvents` 强行禁用**，导致点击页面/非模态弹窗空白区域全部穿透到底层界面！
- **修复**：严禁借 `viewNode` 自身的 `BlockInputEvents` 充当过渡输入锁；改用独立的最顶层瞬态 `Layer_InputShield` 遮罩节点（`UI_2D` 层）接管过渡/关闭期输入阻断。

#### R2. 动态创建的 UI 节点（含 `ModalBlocker` 与 `Layer_*`）Layer 为 `DEFAULT` 而非 `UI_2D`，模态遮罩真机完全失效

- **位置**：[`assets/forge/runtime/cocos-bridge.ts`](assets/forge/runtime/cocos-bridge.ts#L216-L220)、[`assets/forge/runtime/window-stack-state.ts`](assets/forge/runtime/window-stack-state.ts#L55-L68)、[`assets/forge/runtime/window-opening.ts`](assets/forge/runtime/window-opening.ts#L202-L208)、[`assets/boot/Bootstrap.scene`](assets/boot/Bootstrap.scene#L197)
- **根因**：[`Bootstrap.scene`](assets/boot/Bootstrap.scene#L197) 中 2D UI 相机 `_visibility` 为 `33554432`（仅 `Layers.Enum.UI_2D`）。`createCocosNodeHost().createNode()` 直接 `new Node(name)`，默认 `layer = Layers.Enum.DEFAULT`（`1 << 30`），且 `addChild` 不会继承父节点 Layer。Cocos `UITransform.hitTest()` 校验 `(camera.visibility & node.layer) !== 0`，找不到匹配相机直接返回 `false`——**所有 `ModalBlocker_*` 在真机上均无法拦截任何触摸**，默认 `ToastQueue`/`FlyRewardLayer` 创建的节点也不会被 UI 相机渲染。此外 `Layer_*` 与 `ModalBlocker_*` 仅创建时拷贝一次 `rootSize` 且无 `Widget`，屏幕旋转或窗口缩放后遮罩边界错位漏点击。
- **修复**：动态 UI 节点统一设 `Layers.Enum.UI_2D`（或继承容器 `layer`），并在 `Layer_*` 与 `ModalBlocker` 上挂载四边贴合的 `cc.Widget`（`ON_WINDOW_RESIZE`）。

#### R3. 静态导入被引擎配置禁用的 `Sorting2D` 模块 + 污染 Cocos 全局 `RichText` 池

- **位置**：[`assets/forge/runtime/rich-text-order.ts`](assets/forge/runtime/rich-text-order.ts#L1) & [`L42-L51`](assets/forge/runtime/rich-text-order.ts#L42-L51)、[`assets/forge/runtime/cocos-bridge.ts`](assets/forge/runtime/cocos-bridge.ts#L20)、[`settings/v2/packages/engine.json`](settings/v2/packages/engine.json#L35-L37)
- **根因**：
  1. `settings/v2/packages/engine.json` 明确关闭了 `"sorting-2d": { "_value": false }`，但 `cocos-bridge.ts` 和 `rich-text-order.ts` 均从 `'cc'` 静态导入 `Sorting2D`/`SortingLayers`，发布裁剪包运行即异常。
  2. Cocos 3.8 所有 `RichText` 共享全局 `_labelPool`。`RichTextOrder.applyToRun` 往池化子节点挂载 `Sorting2D`，而 `releaseRun` 仅置 `sortingOrder = 0` 未设 `sort.enabled = false` 或移除组件，污染全游戏无关 `RichText` 的渲染层级并破坏合批。
- **修复**：若不需要 2D 排序模块则移除 `RichTextOrder`/`assignWindowSortingOnce`；若需要则在 `engine.json` 启用 `sorting-2d`，并在 `releaseRun` 禁用或移除 `Sorting2D`。

#### R4. `VirtualList` 水平网格布局数学错误

- **位置**：[`assets/forge/runtime/virtual-list-layout.ts`](assets/forge/runtime/virtual-list-layout.ts#L62) & [`L122-L132`](assets/forge/runtime/virtual-list-layout.ts#L122-L132)
- **根因**：`horizontal` 模式下，`rebuild()` 将 `itemHeight` 当主轴宽度、`spacingX` 当主轴间距；`place()` 在计算纵轴位置 `crossPos` 时却依然使用 `col * (itemWidth + spacingX)`——**完全忽略 `spacingY`**，且把节点尺寸设为 `w = rowH, h = itemWidth`（宽高语义彻底互换）。
- **修复**：统一 X 轴用 `itemWidth` / `spacingX`、Y 轴用 `itemHeight` / `spacingY`（或改用轴无关命名 `mainExtent`/`crossExtent`/`mainSpacing`/`crossSpacing`）。

#### R5. `SpriteSlotBinder` 在池化节点上残留已销毁 `SpriteFrame` 悬空引用 + 目标销毁崩溃

- **位置**：[`assets/forge/runtime/sprite-slot.ts`](assets/forge/runtime/sprite-slot.ts#L34-L79)
- **根因**：当 `owner` 销毁（如 `keepOne` 弹窗关闭、列表格子回收）释放 `activeLease` 触发 `decRef(true)` 销毁贴图时，`SpriteSlotBinder` 未把 `targetNode` 的 `spriteFrame` 还原为占位图/`null`，复用时持有悬空销毁资产。同时 `bind()`（热命中与冷回调）未校验 `host.isDestroyed(targetNode)`，目标销毁后直接崩溃并泄漏租约。
- **修复**：`owner.onDispose` 时同步将 `targetNode` 重置为占位图；所有写 `targetNode` 前校验 `!host.isDestroyed(targetNode)`；暴露错误回调而非吞错。

#### R6. `GuideCutoutOverlay` 目标同帧销毁崩断触摸分发 + 静止态 60FPS 重建 3 个 GPU 网格

- **位置**：[`assets/forge/runtime/GuideCutoutOverlay.ts`](assets/forge/runtime/GuideCutoutOverlay.ts#L111-L126), [`L151-L155`](assets/forge/runtime/GuideCutoutOverlay.ts#L151-L155), [`L288-L365`](assets/forge/runtime/GuideCutoutOverlay.ts#L288-L365)
- **根因**：
  1. `shield.hitTest` 直接 `step.target.value.getComponent(UITransform)!` 未校验 `isValid(..., true)`，若目标节点同帧销毁，Cocos 全局触摸命中检测直接抛空指针异常。
  2. `update(dt)` 每帧无条件调用 `draw()`：即使动画已结束且目标静止，仍以 60FPS 重复执行 `Widget.updateAlignment()`、祖先链遍历、分配 15+ 个 `Vec3`/`Color`/数组、清空并重新三角化上传 `holeMask`/`shade`/`outline` 三个 `Graphics` 顶点缓冲。
  3. 未校验 `skipButton` 与 `inputShield` 的兄弟层级顺序（放反即无法跳过）；且 [`AndroidBackRouter`](assets/forge/runtime/native-events.ts#L34-L41) 只查 `UIManager` 的 `overlayKind === 'guide'`，感知不到独立组件 `GuideCutoutOverlay`，引导中按安卓返回键直接关闭底层页面。
- **修复**：`hitTest` 补 `isValid(node, true)` 守卫；对 `(bounds, hole, shade)` 做脏值检测，仅变化或动画期重绘并复用临时对象；将引导遮罩接入统一栈/返回键拦截体系。

#### R7. `ForgeView.onViewTick` 与 `watchCocosViewport` 调度在 `Director.EVENT_BEFORE_DRAW`

- **位置**：[`assets/forge/runtime/cocos-bridge.ts`](assets/forge/runtime/cocos-bridge.ts#L117)、[`assets/forge/runtime/cocos-viewport.ts`](assets/forge/runtime/cocos-viewport.ts#L47)
- **根因**：`EVENT_BEFORE_DRAW` 晚于 `update`、`Tween`、`lateUpdate` 及 Cocos `Widget`/`Layout` 排版，导致每帧 UI 更新固定延迟 1 帧生效，且 `watchCocosViewport` 修改尺寸后会永久破坏已失效的子级 `Widget.AlignMode.ONCE` 排版。
- **修复**：建立统一帧调度阶段（`update` → `layout` → `endOfFrame`），将 `onViewTick` 与视口重排前移至 `update` / `EVENT_BEFORE_UPDATE`。

---

### 2.3 `@forge/runtime` — 商业化、隐私合规、热更与网络层

#### P1. `IapRecoveryMachine` 延迟扣款吞单掉单 + 单笔异常阻塞整批补单

- **位置**：[`assets/forge/runtime/iap-recovery.ts`](assets/forge/runtime/iap-recovery.ts#L110-L115), [`L132-L135`](assets/forge/runtime/iap-recovery.ts#L132-L135), [`L184-L249`](assets/forge/runtime/iap-recovery.ts#L184-L249)
- **根因**：
  1. **真金白银吞单**：客户端收银台返回 `cancelled` 时，`L133` 直接把本地收据永久标为 `'cancelled'`。当 App Store / 微信 / 支付宝异步扣款成功并在下次 `queryUnfinishedTransactions()` 推回该订单时，`L110-L111` 与 `L226-L227` 看到 `existing.status !== 'pending'`，**跳过 `verifyWithServer()` 直接调用 `finishTransaction()` 核销订单**，导致玩家扣费成功却永远拿不到货！
  2. **毒丸阻塞**：`runRecoveryPass()` 两个循环都无单笔 `try/catch`，首笔异常订单（如冲突/校验失败）会中断整批补单，导致后续正常已支付订单全部饿死。
  3. **状态断链**：`channelToken` 与 `pendingAckOrders` 未持久化，重启后补单丢失凭证；`commitOrder` 已加账但 `finishTransaction` 网络失败时返回 `'pending-recovery'`，误导 UI 显示“未到账”。
- **修复**：不得仅凭前端取消回调终结订单，凡平台返回的未完结交易必须先过 `verifyWithServer()` 再决定发货或核销；收据持久化 `channelToken` 与 `ackPending`；恢复循环按订单隔离异常并返回结构化汇总。

#### P2. `RewardedAdController` 超时永久死锁在 `'settling'` 并永久静音全游戏

- **位置**：[`assets/forge/runtime/rewarded-ads.ts`](assets/forge/runtime/rewarded-ads.ts#L115-L137) & [`L150`](assets/forge/runtime/rewarded-ads.ts#L150)
- **根因**：`showTimeoutMs` 触发时 `shown === true`，或驱动返回 `void` / 异步 `Promise` 取消函数时，`abortLoading()` 均返回 `false`，导致 `finish()` 永远不被调用：
  - `stateSig` 永久停留在 `'settling'`，后续所有广告请求全部返回 `busy:settling`；
  - `L150` 在加载期申请的 `AudioEngine` 静音锁永不释放，整局游戏彻底无声。
  - 另外加载阶段即静音导致请求广告期间最长 8s 突兀静音；加载超时后若慢广告弹出播放，用户看完 30s 却因 `settled === true` 得不到任何奖励。
- **修复**：仅在真正展示期申请音频挂起；超时/销毁须保证释放音频锁并设硬兜底复位；正确处理异步 `abort()` 结算。

#### P3. 隐私合规门禁多处绕过（审核一票否决风险）

- **位置**：[`assets/forge/runtime/channel-sdk-session.ts`](assets/forge/runtime/channel-sdk-session.ts#L129-L170)、[`assets/forge/runtime/pal-privacy.ts`](assets/forge/runtime/pal-privacy.ts#L85-L123) & [`L177-L209`](assets/forge/runtime/pal-privacy.ts#L177-L209)
- **根因**：
  1. `ChannelSdkSession.ads.mountBanner` 漏调用 `this.privacy?.assertConsented(...)`（`showInterstitial`/`showRewarded` 均有），APK 同意隐私前即可触发广告 SDK 初始化。
  2. 小游戏模式 `status` 默认 `'passthrough'`（`consented === true`），使所有三方 SDK 初始化与设备信息读取在 `wx.requirePrivacyAuthorize` 同意前直接放行；`whenConsented` 在 passthrough 分支忽略 `owner.onDispose` 且未检查 `this.disposed`。
  3. `registerThirdPartySdk` / `grantConsent` 异步执行 `init()` 无 `.catch()` 导致未处理拒绝，且不检查触发前是否已取消/销毁；`declineConsent()` 未删除持久化同意标记，重启后静默恢复已同意。
- **修复**：全量 SDK 入口统一收口隐私检查；将小游戏隐私授权纳入真实 `pending -> granted/declined` 状态机；隔离异步 `init()` 错误；撤回同意同步清除持久化存储。

#### P4. `HotUpdateValidator` 路径穿越漏洞 + 纯字符串读写损坏二进制资产 + 32 位弱校验

- **位置**：[`assets/forge/runtime/pal-native.ts`](assets/forge/runtime/pal-native.ts#L40-L44), [`L145-L166`](assets/forge/runtime/pal-native.ts#L145-L166), [`L240-L261`](assets/forge/runtime/pal-native.ts#L240-L261), [`L323-L342`](assets/forge/runtime/pal-native.ts#L323-L342)
- **根因**：
  1. **路径穿越**：`fileStagePath` 直接拼接 `releaseId`/`bundle`/`filePath`，不校验 `..` / `\` / 绝对路径，可覆写 `hotupdate/active-pointer.json` 及外部文件。
  2. **损坏二进制资源**：`HotUpdateFsAdapter` 和 `downloadFile` 均按 UTF-8 `string` 读写，并循环 `new TextEncoder()` 算字节长度，Cocos 热更包内的 `.png`/`.astc`/`.mp3`/`.cconb`/`.bin` 全部损坏；且校验使用非加密 32 位 FNV-1a 而非 SHA-256。
  3. **状态缺陷**：`stageAndActivate()` 无并发互斥锁；`validateManifest()` 不检测依赖环；`writePointerAtomically()` 的备份恢复逻辑误嵌套在主指针恢复的 `catch` 中；旧版 `releases/<old>` 目录永不 GC。
- **修复**：热更模块必须基于 `Uint8Array`/流式文件接口 + SHA-256 + 严格路径段白名单 + 单飞锁 + 旧版本清理重写（或在核心模板中移除该原型，抽为独立可选 Kit）。

#### P5. 抖音小游戏 HTTP 请求因 `dataType: 'text'` 必败 + 底层错误被彻底吞没

- **位置**：[`assets/forge/runtime/http.ts`](assets/forge/runtime/http.ts#L186-L235), [`L268`](assets/forge/runtime/http.ts#L268), [`L290`](assets/forge/runtime/http.ts#L290), [`L316`](assets/forge/runtime/http.ts#L316), [`L425-L447`](assets/forge/runtime/http.ts#L425-L447)
- **根因**：`createWechatTransport` 传 `dataType: 'text'`，抖音 `tt.request` 仅识别 `'string'`，不识别值默认按 `'json'` 解析成 Object，随后在 `L268` 被 `typeof response.body !== 'string'` 拒绝并报 `HTTP_NETWORK`。同时 `L426` 展开 `...request` 混传冗余字段、`L435-L439` 将响应头拼 `\n` 再拆行破坏数组/多行头、`L444` `task.abort()` 漏判空、`L186-L235` 同步抛错与异步拒绝对调用方不一致、`L290`/`L316` 彻底丢弃原始网络与 JSON 解码错误 `cause`。
- **修复**：抖音传 `dataType: 'string'`（或按类型兼容处理），移除多余展开与头重序列化，所有请求错误统一异步 reject 并保留原生 `Error.cause`。

---

### 2.4 `tools/forge/` 与 `extensions/forge-release/`

#### T1. MCP `execute_javascript` 调用约定自相矛盾 + 批量创建失败覆写已有 `.meta` UUID

- **位置**：[`tools/forge/view-bindings.mjs`](tools/forge/view-bindings.mjs#L90-L120)、[`tools/forge/luban.mjs`](tools/forge/luban.mjs#L158-L205)、[`tools/forge/creator-roundtrip.mjs`](tools/forge/creator-roundtrip.mjs#L53-L80)
- **根因**：`creator-roundtrip.mjs` 传入顶层脚本（读取 `args.*` 并直接 `return`），而 `view-bindings.mjs` 与 `luban.mjs` 传入 `async function run(env) { ... env.args ... }` **且从未调用 `run`**，也不检查返回结果——两者必有一方在实时 MCP 下空转或报错。更危险的是 `view-bindings.mjs` 每 12 个一批创建，第 2 批失败进入 `catch` 后会循环**全部**条目执行 `writeFile('${abs}.meta', ...)`，直接覆盖第 1 批 Creator AssetDB 刚生成的真实 UUID！且 `view-bindings.mjs:88` 更新已有文件后从未触发 MCP `refresh-asset`。
- **修复**：抽离唯一共享的 `assetdb-sync.mjs`，统一经过实测验证的 `execute_javascript` 契约，按文件记录已成功清单，绝不覆写已存在的 `.meta`。

#### T2. `mcp.mjs` 端口 SSRF 绕过 + SSE 解析崩溃 + 并发初始化竞态

- **位置**：[`tools/forge/mcp.mjs`](tools/forge/mcp.mjs#L9-L83)
- **根因**：仅校验 `config.host` 为 loopback，未校验 `config.port`（实测 `port: "25221@evil.com"` 拼出 `http://127.0.0.1:25221@evil.com/...`，`new URL(...).hostname` 变为 `evil.com`）。SSE 解析在无 `data:` 行时 `at(-1).slice(5)` 直接 `TypeError` 且不按 JSON-RPC `id` 匹配；并发 `call()` 重复初始化覆盖 `session`；`schemas()` 跳过初始化与项目校验直接发请求。
- **修复**：强校验 `port` 为 `1..65535` 安全整数并用 `URL` 验证 `hostname`；重写 SSE 块解析与 `id` 匹配；共享单飞 `initPromise` 并发送 `notifications/initialized`。

#### T3. `prefab-parser.mjs` 与 `game-bindings.mjs` 对嵌套预制体多实例错乱、Prefab Variant 漏检

- **位置**：[`tools/forge/prefab-parser.mjs`](tools/forge/prefab-parser.mjs#L87-L179) & [`L268-L289`](tools/forge/prefab-parser.mjs#L268-L289)、[`tools/forge/game-bindings.mjs`](tools/forge/game-bindings.mjs#L197-L298)
- **根因**：
  1. `prefab-parser.mjs` 将同一预制体中所有 `cc.PrefabInstance` 的覆盖项混入单个全局 `Map<fileId, overrides>`，同一子预制体实例化两次即互相覆写 `_name` 误报 `FORGE_BIND_DUPLICATE`；`L289` 用宿主 `records` 数组解引用子预制体组件的 `__prefab.__id__` 错指无关对象；Variant 递归无环检测，忽略 `mountedChildren`/`mountedComponents` 及祖先容器改名。
  2. `game-bindings.mjs` 直接跳过所有 Prefab Variant（Variant 根 `_components` 为空）；`childAt` 缺判空易 `TypeError` 且未优先检查嵌套根覆写名；`prefab-roles.mjs:27` 漏检 `forgeMaskHost` 位于 `forgePanel` 子树内的情况。
- **修复**：构建唯一的 `cocos-prefab-graph.mjs`，按 `PrefabInstance` 独立隔离覆盖并完整物化嵌套/Variant 树后，再统一驱动绑定生成与静态审计。

#### T4. 发布构建钩子平台错配 + MD5 缓存绕过资产排除检查 + 原生包解压内存爆炸

- **位置**：[`extensions/forge-release/hooks.cjs`](extensions/forge-release/hooks.cjs#L9-L38)、[`tools/forge/build-output-audit.mjs`](tools/forge/build-output-audit.mjs#L216) & [`L245`](tools/forge/build-output-audit.mjs#L245)、[`tools/forge/native-package-audit.mjs`](tools/forge/native-package-audit.mjs#L53-L60)
- **根因**：
  1. `hooks.cjs` 将除 `bytedance-mini-game` 之外的所有构建平台（含 Android/iOS/Web）默认按 `'wechat'` 检查直接报错；使用默认 1MB `maxBuffer` 与 PATH 中的 `node`；`channels/douyin-entry.cjs` 将代码插在 `'use strict';` 之前破坏严格模式且与 `migu-android.cjs` 均为孤立死脚本；`package.json` 的 `verify:release` 无参必败。
  2. `build-output-audit.mjs:245` 只扫描 `endsWith('config.json')`，开启 Cocos MD5 Cache 后文件名为 `config.<hash>.json`，导致 `FORGE_EXCLUDED_ASSET_EMITTED` 审计扫描 0 个文件静默放行；`L216` `_RF.push` 正则写死首参 `{}`，漏检模块对象参数形式。
  3. `native-package-audit.mjs:53` 对 `.apk`/`.aab`/`.ipa` 全量 `readFile` + 同步 `unzipSync`，为校验 4 字节 Mach-O 魔数竟将 100MB+ 可执行文件整块解压进内存。
- **修复**：`hooks.cjs` 完整映射构建平台并扩大 buffer；`build-output-audit.mjs` 统一正则匹配 `(?:cc\.)?config(?:\.[\w-]+)?\.json` 并放宽 `_RF.push` 首参；原生包审计改用流式读取 ZIP 中央目录。

---

## 三、P1 级高危 Bug（内存泄漏 / 竞态 / 静默失效 / 逻辑错误）

### 3.1 Core 内核与模拟套件

1. **`EffectNode` 自销毁重入泄漏与 `activeConsumer` 污染**（[`signals.ts:67-108, 311-369`](assets/forge/core/signals.ts#L311-L369)）：`execute()` 在 `runCleanups()` 后未复查 `this._active`，自销毁后继续执行并泄漏 `cleanups`/`deps`；`flushEffects()` 与 `runCleanups()` 未暂停 `activeConsumer`，在 `effect` 内部写信号或释放子 Scope 会把其他 `effect` 清理逻辑中的信号读取错误收集为当前 `effect` 的依赖。
2. **`Scope` 清理与异步守卫多处隐患**（[`scope.ts:77-96, 130-148, 186-205, 278-286`](assets/forge/core/scope.ts#L77-L205)）：
   - `disposeInternal` 先整体快照再清空 `cleanups`，LIFO 先执行的清理无法取消尚未执行的兄弟清理；
   - `listen()` 在同步订阅回调内触发 `scope.dispose()` 时抛错且泄漏 `rawOff()`；
   - `guardAsync()` 在已释放 Scope 上若 `onLateResolve` 抛错会触发 `ERR_UNHANDLED_REJECTION`；
   - `holdLease()` 原地覆写 `lease.release`：对 frozen 对象泄漏内存至 Scope 销毁，对 sealed/只读属性直接抛 `TypeError`。
3. **`CalendarClock` 与 `SecondTicker` 失效陷阱**（[`calendar-clock.ts:44-49, 118-127`](assets/forge/core/calendar-clock.ts#L118-L127)、[`clock.ts:179-184, 206-288`](assets/forge/core/clock.ts#L206-L288)）：
   - 未同步前客户端偏快的时间会锁高 `maxObservedDayIdx`，同步正确服务器时间后未来数日 `onDayChange` 被静默吞掉；
   - 任意回调抛错因重调度未放在 `finally`，永久杀死全应用跨天检测或 `SecondTicker`；
   - `SecondTicker.second` 信号在无 `subscribe()` 时永不更新；`setTimeout` 提前 1ms 触发时会同一秒重复广播所有回调；`createStopwatch` 传入已释放 Scope 时泄漏 `clock.onStateChange`。
4. **`RedDotEngine.bindSignal()` 泄漏、脏槽位与双波毛刺**（[`red-dot.ts:183-209, 330-340`](assets/forge/core/red-dot.ts#L183-L209)）：丢弃 `owner.onDispose(release)` 的注销句柄导致手动/引擎销毁后残留回调；首次 `source()` 校验失败后槽位残留 `'signal'` 且泄漏 `regScope`；经内部 `effect` 中转引入两波次状态撕裂且丧失惰性求值。
5. **存储与 Luban 缺陷**：
   - [`storage.ts:289-298`](assets/forge/core/storage.ts#L289-L298) & [`AccountStore.ts:50`](assets/code/lobby/account/AccountStore.ts#L50)：`TransactionalPersistStore.dispose()` 直接销毁注入的共享 `PersistStore`；`flush()` 抛错时 `disposed` 保持 `false` 但已清空 `children`/`ledgers`。
   - [`storage-preferences.ts:193-205, 227-263`](assets/forge/core/storage-preferences.ts#L193-L263)：`PersistStore.dispose()` 在 `flush()` 失败时未取消定时器也未标 `disposed`；`ImmediatePersistStore.in()` 每次新建独立实例，同命名空间多引用缓存不同步且不级联 `dispose()`。
   - [`storage-receipts.ts:51-53, 115-124, 315-393`](assets/forge/core/storage-receipts.ts#L51-L124)：`JSON.stringify` 对对象键序敏感致合法重放误报冲突，`|` 分隔符未转义可碰撞，无重入保护，`reconcilePending` 未知 `action` 落入 commit 分支；归档收据每笔写 2 个永久存储键永不清理，长期玩家直接撑爆微信/抖音 10MB 存储上限。
   - [`luban.ts:11-23`](assets/forge/core/luban.ts#L11-L23)：`unwrapLubanJson` 强校验 `Array.isArray`，完全不支持 Luban `mode="one"` 单例全局表。

### 3.2 Runtime UI、资源、列表、提示与引导层

6. **`UIManager` 节点泄漏、生命周期错配与栈竞态**：
   - **节点泄漏**（[`window-opening.ts:107-190`](assets/forge/runtime/window-opening.ts#L107-L190)、[`window-closing.ts:225-242`](assets/forge/runtime/window-closing.ts#L225-L242)）：`keepOne` 取出后 `preloadAssets` 失败或 `owner` 销毁时只销毁 Scope 未 `destroyNode(viewNode)`；`UIManager.dispose()` 泄漏 4 个 `Layer_*` 根节点。
   - **Scope 错配**（[`window-opening.ts:165`](assets/forge/runtime/window-opening.ts#L165)）：`createView` 收到的是单次打开的 `visualScope` 而非实例级 `shellScope`，池化复用时首次关闭即永久杀死 `createView` 绑定的租约/订阅。
   - **并发竞态**：Scene 异步加载无单调序号，慢加载覆盖后打开的 Scene；`entering` 中的 Popup 过渡结束会越过上方 Modal 强行解锁输入（[`window-opening.ts:289-297`](assets/forge/runtime/window-opening.ts#L289-L297)）；中间弹窗关闭致下方弹窗永久锁死；`enqueuePopup` 加载期不占位，直接 `ui.open()` 可插队叠窗；快速双击同一按钮产生重复堆叠实例；`UIManager.dispose()` 时 `removeFromLayer` 仍触发下层 `onResume()`；Phase-2 清理抛错覆盖已完成的 `completed` 结果（[`window-closing.ts:97-98`](assets/forge/runtime/window-closing.ts#L97-L98)）。
7. **`ForgeComponent` 压缩碰撞与僵尸 Scope**（[`forge-component.ts:17-22, 79-83, 112-121`](assets/forge/runtime/forge-component.ts#L17-L121)）：组件缓存使用 `${path}::${componentType.name}`，生产混淆后短类名碰撞返回错误组件；`onDestroy()` 后访问 `this.scope` 静默创建永不释放的僵尸 Scope；`onDispose()` 抛错跳过 `_scope.dispose()`。
8. **`AssetCache` 与 `createCocosAssetDriver` 租约泄漏和估算失真**（[`asset-cache.ts:252-255, 305-328`](assets/forge/runtime/asset-cache.ts#L252-L328)、[`cocos-assets.ts:47-89`](assets/forge/runtime/cocos-assets.ts#L47-L89)）：`mintLease` 中 `owner.holdLease` 抛错永久泄漏 `activeLeases`；`loadBundle` 无并发去重；`estimateAssetBytes` 把整张图集（16–64 MiB）算到每张 `SpriteFrame` 头上导致 32MiB LRU 疯狂驱逐抖动，而 `Prefab`/`AudioClip`/`SpriteAtlas` 均低估为 64KiB；`trimLru`/`onLowMemory`/`dispose` 缺单条异常隔离；`dispose()` 未清 `lowMemoryListeners`。
9. **过渡动画与视口监听竞态**（[`cocos-transition.ts:9-53`](assets/forge/runtime/cocos-transition.ts#L9-L53)、[`cocos-viewport.ts:14-22`](assets/forge/runtime/cocos-viewport.ts#L14-L22)、[`viewport-layout.ts:24`](assets/forge/runtime/viewport-layout.ts#L24)）：`playCocosScaleFadeTransition` 仅在 `scope.stopAnimation` 释放租约，传入长 Scope 即永久锁死属性并冻结视口；进场中途关闭先 `restore()` 跳至 100% 再淡出造成闪烁；`holdTransitionLayout` 用 `WeakMap.set` 覆盖重叠过渡锁；`viewportInvalidator` 丢弃 `layout()` 执行期重入触发的脏标记。
10. **`VirtualList` 位置脱节与原点固化**（[`virtual-list.ts:28, 63-79, 245-246, 304-315`](assets/forge/runtime/virtual-list.ts#L63-L315)）：列表缩容或视口变大时仅 clamp `scrollOffset` 不更新 `contentNode` 坐标，列表滞留屏幕外；全局 `BASELINE_ORIGIN_BY_CONTENT` 永久锁死首次挂载（常早于 `Widget` 排版）时的过时坐标且不监听视口缩放；`warmSlots` 抛错使 `warming` 永久锁死；`part-prefab` 失败未 `await whenReady()` 触发未处理拒绝。
11. **`ToastQueue` / `FlyRewardLayer` / `FeedbackController` / `SafeWidget` / `Guide` 逻辑缺陷**：
    - [`toast-queue.ts:115-157`](assets/forge/runtime/toast-queue.ts#L115-L157)：长短时长混用时 `slotOrder` 只增不减把长提示顶出屏幕；新插入时未重算旧项位置产生 1 帧重叠。
    - [`fly-reward-layer.ts:78-81, 91-112, 150-188`](assets/forge/runtime/fly-reward-layer.ts#L91-L188)：回调内重入 `spawn`/`skipAll`/`dispose` 或抛错破坏 `particles` 压缩产生 `undefined` 空洞崩溃；`0 < count < 1` 泄漏 `batches` 永不触发 `onComplete`；回收池不清 `spriteAsset`。
    - [`overlays.ts:155-283`](assets/forge/runtime/overlays.ts#L155-L283)：`FeedbackController` 震屏硬锁绝对 `stageBaseline`，强行覆盖震屏期间相机移动；`rootScope` 创建后从未挂载任何内容。
    - [`safe-area.ts:285-289`](assets/forge/runtime/safe-area.ts#L285-L289) & [`SafeWidget.ts:82-90, 142-143, 253-254, 305-319`](assets/forge/runtime/SafeWidget.ts#L82-L319)：单边适配仍按四边校验导致窄栏抛 `FORGE_SAFE_WIDGET_OUTSIDE` 被吞掉而完全不对齐；监听全部祖先 `TRANSFORM_CHANGED` 造成动画期每帧重排；抖音错取 `screenWidth/screenHeight` 且丢失 `screenTop`；`sx/sy === 0` 除零出 `NaN`；`panelAspect` 与 `screenMenu` 为不可达死代码。
    - [`guide-focus.ts:156-216`](assets/forge/runtime/guide-focus.ts#L156-L216)、[`guide.ts:128, 192-229`](assets/forge/runtime/guide.ts#L128-L229)、[`guide-cutout.ts:67-102`](assets/forge/runtime/guide-cutout.ts#L67-L102)：`GuideTargetRegistry.dispose()` 挂死所有 `wait()` Promise 并泄漏 `owner` 监听；`GuideRunner` 在 `stepScope` 被外部释放时把失败步骤误记为完成写入存档，且禁止无限等待导致玩家停顿超 30s 直接崩溃；`CutoutFocusController` 用局部坐标算屏幕挖洞且冻结 `goal` 导致移动目标软锁死。

### 3.3 音频、SDK、画质与遥测层

12. **音频双后端与核心调度缺陷**（[`minigame-audio.ts`](assets/forge/runtime/minigame-audio.ts#L29-L178)、[`native-audio.ts`](assets/forge/runtime/native-audio.ts#L49-L178)、[`audio.ts`](assets/forge/runtime/audio.ts#L98-L166) & [`L306-L434`](assets/forge/runtime/audio.ts#L306-L434)、[`cocos-native.ts`](assets/forge/runtime/cocos-native.ts#L80-L86)）：
    - 小游戏 BGM `onStop` 无退避无上限同步 `ctx.play()`，系统打断时死循环风暴；`maxPool` 仅限空闲池不限活跃 SFX 实例，并发瞬间耗尽小游戏系统上限；无 `off*` 宿主复用上下文累加重复监听；缺 BGM `onError` 处理。
    - 原生音频 `play()` 抛错永久泄漏通道；`trimIdlePool()` 递减计数造成节点重名；`startPaused` 用 `play()` 后立刻 `pause()` 在异步解码下漏音；`cocos-native.ts:80` `play()` 漏 `isValid` 校验。
    - `AudioEngine` 冷加载 SFX 时 `loadScope` 先于 `owner` 释放，导致 `AudioClip` 先被 `decRef` 销毁而声音仍在播放；冷加载 BGM 失败未清 `activeBgm` 与 `detachOwner`；`reconcileSuspension()` 对无暂停状态的 SFX 重复 `resume()` 触发重播爆音；`lastTriggerByKey` 无限增长。
13. **渠道 SDK / 录屏 / Banner 死锁与能力误判**（[`minigame-adapter.ts`](assets/forge/runtime/minigame-adapter.ts#L74-L449)、[`douyin-recorder.ts`](assets/forge/runtime/douyin-recorder.ts#L36-L205)、[`channel-ads.ts`](assets/forge/runtime/channel-ads.ts#L177-L279)、[`sdk-invocation.ts`](assets/forge/runtime/sdk-invocation.ts#L26-L109)、[`sdk-operations.ts`](assets/forge/runtime/sdk-operations.ts#L11-L95)、[`minigame-discovery.ts`](assets/forge/runtime/minigame-discovery.ts#L88-L115)）：
    - 单次广告销毁异常永久置 `adCleanupFailed = true`（Banner 置 `failedUntil = Infinity`）整局锁死广告；`inputText` 取消时 `hideKeyboard` 失败永久置 `keyboardClosing = true` 锁死键盘；微信支付未绑定 `signal.onAbort` 且 `err.errCode` 无判空。
    - 抖音录屏中止 `stop()` 永久锁死在 `'stopping'`；中止 `start()` 不调用 `manager.stop()` 致后台静默录屏 300s；`dispose` 后调用永久挂起；假设 `res.duration` 单位为秒。
    - `sdk-invocation.ts` 使用原生 `setTimeout`（跳转微信/支付宝后台期间直接超时）并把 `SDK_TIMEOUT` 篡改为 `FORGE_SCOPE_DISPOSED`；`sdk.close()` 漏销毁已挂载 Banner；`initialize()` 失败永久缓存不可重试；`capabilities.rewardedVideo` 只要配了任意广告位（含 Banner）即返回 `true`；`minigame-discovery.ts:88` 能力检查写错 API 名。
14. **`QualityManager` 环形缓冲区错读 + 30FPS 永久低画质陷阱**（[`hardware-quality.ts:54-61, 180-209, 271-275`](assets/forge/runtime/hardware-quality.ts#L180-L209)）：切档清零 `sampleCount` 却不清零 `sampleWrite`，后续 `subarray(0, sampleCount)` 读到的全是切档前的旧帧耗；`low` 档锁 30FPS（33.3ms/帧）却要求平均帧耗 `< 15ms` 才能升档，数学上永无可能恢复中画质；双 Signal 更新未包 `batch()`。
15. **`TelemetryQueue`、`MemoryGovernor` 与 `NativeOrderedEventBridge` 缺陷**（[`pal-commercial.ts:115-143, 217-317`](assets/forge/runtime/pal-commercial.ts#L217-L317)、[`native-events.ts:25-70, 196-235`](assets/forge/runtime/native-events.ts#L196-L235)、[`cocos-native.ts:33`](assets/forge/runtime/cocos-native.ts#L33)）：
    - `TelemetryQueue` 发送失败不重试、反从尾部丢弃最新事件、每次 `track()` 都重调 `readDeviceContext()`，隐私未同意时恢复的磁盘缓存永不续传。
    - `MemoryGovernor` 调完 `ui.purgeIdlePool()` 又调 `assets.onLowMemory()`（触发 `UIManager` 订阅二次清池），`warmupsHalted` 全框架无人读取；`trimPool`/`collect` 无异常隔离。
    - `cocos-native.ts:33` 在 Web/小游戏直接读 `native.jsbBridgeWrapper` 崩溃；`postFromNative` 的 `JSON.parse` 无 `try/catch` 且后台队列无上限；`AndroidBackRouter` 若退出确认弹窗未 settle 会永久锁死返回键。

### 3.4 工具链与静态门禁

16. **静态门禁漏检、误报与环境兼容问题**：
    - [`module-resolution.mjs:63-70`](tools/forge/module-resolution.mjs#L63-L70)：`ts.readConfigFile` 永不抛错导致 `FORGE_TSCONFIG_MISSING` 为死代码；`extractImports` 漏检 `import x = require(...)` 与 `import('...').T` 类型引用。
    - [`bundle-audit.mjs:165, 247-270, 328-358, 429-461`](tools/forge/bundle-audit.mjs#L158-L358)：`core/` 导入 `'node:fs'`（`target === null`）绕过 `FORGE_CORE_IMPURE`；`shared/contracts/` 值导入 `@forge/runtime` 绕过 `FORGE_CONTRACT_VALUE_IMPORT`；ViewModel 纯净度误扫 `import type` 却漏检非 `ViewModel/Store/Session` 后缀的纯逻辑文件；读取易过期的 `temp/.../resolution-detail-map.json`；Windows 盘符大小写差异可使 `startsWith` 静默失效。
    - [`game-bindings.mjs:121-146, 188, 267`](tools/forge/game-bindings.mjs#L121-L267)：用子串 `@ccclass(` 漏检无括号装饰器与 `@_decorator.ccclass`；按文件名索引脚本遇同名文件覆写；空路径 `""` 静态通过但 `ForgeComponent.resolveBoundNode("")` 运行必崩。
    - [`luban.mjs:37, 79-116, 285-288`](tools/forge/luban.mjs#L37-L288) & [`table.mjs:33, 104-110`](tools/forge/table.mjs#L33-L110)：.NET 9/10 缺 `--roll-forward Major`；Windows 硬编码 `pwsh`；错误 JSON 正则易截断无 `try/catch`；删除/重路由配表不清理旧包残留 JSON；`table.mjs` 未处理可空类型 `int?`/标签/外置 `__beans__.xlsx` 类型转型，且 `.forge-lock` 异常退出后永久残留。
    - [`test-loader.mjs:71`](tools/forge/test-loader.mjs#L71)：转译目标 `ES2022`（`useDefineForClassFields: true`）与 Cocos Creator（`false`）类字段语义冲突，且缺 `inlineSourceMap`。
    - [`project-artifacts.mjs:23`](tools/forge/project-artifacts.mjs#L23) & [`prefab-codegen.mjs:92-118`](tools/forge/prefab-codegen.mjs#L92-L118)：校验漏传 `--out` 必然误报 `FORGE_BINDING_STALE`；`generateBundleAssetKeys` 对数字/中文文件名或同 stem 资源生成非法 TS 语法。
    - [`cli.mjs:22-78`](tools/forge/cli.mjs#L22-L78)：手写 `parseArgs` 不支持 `--flag=value`、`--help` 会直接跑 `check`；`validateSafeCodeOutPath` 在 Windows 下区分大小写可被绕过。

---

## 四、P2 级问题与性能 / 内存热点

| 优先级 | 位置                                                                                                                                                                                                                                                          | 问题描述与优化方向                                                                                                                                                                                                                                                                                                                            |
| :----: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **高** | [`storage-envelope.ts`](assets/forge/core/storage-envelope.ts#L26-L38) & [`L208-L243`](assets/forge/core/storage-envelope.ts#L208-L243)<br>[`storage.ts`](assets/forge/core/storage.ts#L158-L188)                                                             | **单次事务触发 ~15 次 JSON 编解码 + 三重转义 + 小游戏全盘 `getStorageInfoSync()` 同步 IPC**。每次 `writeDualSlot` 即使 primary 合法仍全量解码验证 backup；小游戏每次读缺省键都同步遍历全存储键表。**优化**：拆分轻量信封校验、仅 primary 损坏时读 backup、WAL 存结构化对象、内存维护键集合 `Set<string>`。                                    |
| **高** | [`virtual-list.ts`](assets/forge/runtime/virtual-list.ts#L269-L295)                                                                                                                                                                                           | **每滚动 1 像素分配新 `Set` + `Array.from` 并全量重设所有可见格子的尺寸与坐标**。**优化**：`[startIdx, endIdx]` 未变化时 O(1) 短路返回，复用临时容器。                                                                                                                                                                                        |
| **高** | [`GuideCutoutOverlay.ts`](assets/forge/runtime/GuideCutoutOverlay.ts#L151-L155)                                                                                                                                                                               | 静止高亮状态仍 60FPS 重建 3 个 `Graphics` GPU 缓冲。**优化**：脏矩形比对 + 复用临时 `Vec3`/`Color`。                                                                                                                                                                                                                                          |
| **高** | [`kits/simulation/clock.ts`](assets/forge/kits/simulation/clock.ts#L28-L36) & [`L109-L120`](assets/forge/kits/simulation/clock.ts#L109-L120)                                                                                                                  | 数组 `splice` $O(N)$，且存在暂停组时**每弹出 1 个事件全量重排 $O(N \log N)$**（单帧高达 $O(K \cdot N \log N)$）。**优化**：改索引最小堆 + 暂停组独立挂起队列。                                                                                                                                                                                |
| **中** | [`signal-dependencies.ts`](assets/forge/core/signal-dependencies.ts#L39-L62)<br>[`scope.ts`](assets/forge/core/scope.ts#L20)                                                                                                                                  | 首次求值读取 $D$ 个信号时链表去重为 $O(D^2)$；`Scope.children` 用数组 `indexOf + splice` 为 $O(N^2)$。**优化**：`ProducerNode` 记 `lastConsumer/lastPass` 快速去重；`Scope.children` 改 `Set<Scope>`。                                                                                                                                        |
| **中** | [`transform-ownership.ts`](assets/forge/runtime/transform-ownership.ts#L84-L131)                                                                                                                                                                              | `Object.defineProperty` + `Reflect.deleteProperty` 导致 Cocos `Node` 实例永久退化为 V8 字典模式。**优化**：直接移除该打桩器，改由过渡控制器用单调 token 管控动画归属。                                                                                                                                                                        |
| **中** | [`grid-route.ts`](assets/forge/kits/simulation/grid-route.ts#L24-L45)                                                                                                                                                                                         | 每格分配 4 元素数组、用 `Map` 装箱数字且用盲目 BFS。**优化**：内联 4 邻域 + 曼哈顿 A\* + `Int32Array`。                                                                                                                                                                                                                                       |
| **中** | [`node-host.ts`](assets/forge/runtime/node-host.ts#L59-L322)<br>[`settings/v2/packages/engine.json`](settings/v2/packages/engine.json#L193-L216)                                                                                                              | 260+ 行测试专用 `MockRuntimeNode` 随 `@forge/runtime` 打入生产主包；`engine.json` 模板默认启用 `video`/`webview`/`tiled-map`/`dragon-bones`/`spine-3.8`/`physics-2d-box2d`，显著抬高小游戏 4MB 主包压力。                                                                                                                                     |
| **中** | [`bundle-audit.mjs`](tools/forge/bundle-audit.mjs) & [`game-bindings.mjs`](tools/forge/game-bindings.mjs)                                                                                                                                                     | 单次 `npm run check` 遍历 `assets/` 5+ 次、重复读盘并解析 `.ts` AST 3–5 遍、无缓存调 `prettier.resolveConfig`、串行 `stat`。                                                                                                                                                                                                                  |
| **低** | [`contracts-assets-ui.ts`](assets/forge/core/contracts-assets-ui.ts#L24-L39)、[`simulation-clock.ts`](assets/forge/core/simulation-clock.ts#L39-L144)、[`calendar.ts`](assets/forge/core/calendar.ts#L106)、[`errors.ts`](assets/forge/core/errors.ts#L6-L19) | `AssetKey<'Prefab'>` 假泛型把 `lease.asset` 类型推导为字面量字符串 `'Prefab'`；`SimClock` 构造不校验 `<= 32` 且累加 `_elapsedSimMs` 有浮点漂移；`parseISO` 不支持微秒级时间戳；`ForgeError` 缺联合错误码与原生 `Error.cause`；`SignalOptions.label` 被静默丢弃；`RevisionProjection`/`projectSlice` 用 `!==` 未用 `Object.is` 遇 `NaN` 失效。 |

---

## 五、零兼容包袱的彻底重构蓝图

在不考虑向后兼容与重构成本的前提下，本框架最根本的问题不是局部修补，而是**过度引擎无关抽象、历史项目拼装堆叠、与自身极简设计背道而驰**。建议直接重构为严格单向、薄而锋利的四层架构：

```mermaid
flowchart TD
    subgraph CORE["@forge/core (100% 零引擎, 严格无环)"]
        Signals["Signals / Computed / Effect\n(错误缓存 + 隔离清理 + 无全局回滚钩子)"]
        Scope["Scope + ScopeAbortSignal\n(统一 Disposable, Set 子树)"]
        Clock["Clock & Calendar\n(ForegroundClock / CalendarClock / FixedStepClock)"]
        Storage["Unified StorageEngine\n(frame/immediate/tx 合一 + ReceiptLedger)"]
        RedDot["RedDotEngine\n(纯惰性 Computed DAG)"]
        Luban["Luban Core\n(支持 Map / List / One 单例表)"]
    end

    subgraph COCOS["@forge/cocos (直接面向 Creator 3.8, 废弃 NodeHostAdapter)"]
        Frame["FrameScheduler\n(update -> layout -> endOfFrame)"]
        Assets["AssetCache + CocosAssetDriver\n(Bundle 去重 + 真实字节估算 + AssetTypeMap)"]
        UI["UIManager + PopupQueue\n(内聚 2 文件, UI_2D 遮罩 + 顶层 InputShield + 真正接入 ViewRoles)"]
        View["ForgeView / ForgeComponent\n(单一绑定体系, 构造器引用缓存, 挂载即验)"]
        Widgets["VirtualList / Toast / FlyReward / SafeWidget / GuideOverlay\n(零引擎纯数学内核 + 薄 Cocos 适配)"]
        Audio["AudioEngine\n(双后端硬限并发 + 状态跟踪)"]
        Http["HttpClient\n(统一 ScopeAbortSignal + Fetch/XHR/MiniGame 传输)"]
    end

    subgraph KITS["@forge/kits/* (按需选装, 不污染 main 包)"]
        SimKit["kits/simulation\n(DiscreteEventClock 最小堆 + Dijkstra/A* + GridRoute)"]
        ChannelKits["kits/commercial & kits/channels\n(单一 AdManager + IapCoordinator + PrivacyGate + 微信/抖音/原生插件)"]
    end

    subgraph TOOLS["tools/forge (单一 AST 与 Prefab 图谱)"]
        TsCtx["ts-workspace.mjs\n(单次 ts.Program + TypeChecker)"]
        PrefabCtx["cocos-prefab-graph.mjs\n(统一 Prefab / 嵌套 / Variant 物化解析)"]
        Audit["audits/* & codegen/* & assetdb-sync.mjs"]
    end

    COCOS --> CORE
    KITS --> CORE
    KITS -.-> COCOS
    TOOLS -.-> CORE
    TOOLS -.-> COCOS
```

### 七项核心重构举措（按推荐执行顺序）

1. **重构 `@forge/core` 为严格单向无环内核**
   - 修复 `Signals` 异常缓存与恢复、自销毁重入保护、`flushEffects`/`runCleanups` 暂停 `activeConsumer`、依赖链表去重优化。
   - `AssetLease` 改为继承 `Disposable`（删除 `Scope.holdLease`/`stopAnimation`/`returnToPool`，全归口 `scope.own`/`onDispose`），同时将 `ScopeAbortSignal` 下沉到 `core/scope.ts`，打破 `contracts.ts` ↔ `core/*` 的全部循环依赖。
   - 合并 `PersistStore`、`ImmediatePersistStore`、`TransactionalPersistStore` 为单一 `StorageEngine`（`flushMode: 'frame' | 'immediate'` + 私有事务暂存 + 轻量信封校验 + `ReceiptLedger` 规范化 JSON 校验和与归档上限），**删除全局可变 `signal-rollback.ts`**，仅在 WAL 持久化成功后于 `batch()` 中提交 Signal 更新。
   - 重写 `RedDotEngine.bindSignal` 为直接惰性读取 `sourceSignal()`；修复 `CalendarClock` 切后台冻结/死循环及 `SecondTicker` 观察激活与防重放；扩展 `Luban` 支持 `mode="one"` 单例表。
   - 修正 `AssetKey<K extends AssetKind>`，配合 `@forge/cocos` 模块增强的 `AssetTypeMap` 提供真实的 `cc.Prefab`/`cc.AudioClip`/`cc.SpriteFrame` 编译期类型。
2. **废弃 `NodeHostAdapter` 上帝接口与 `MockRuntimeNode`，建立薄而地道的 `@forge/cocos`**
   - 将纯布局/状态算法（`WindowStackModel`、`VirtualListLayout`、`FocusGeometry`、`SafeAreaMath`、`ToastTimeline`、`FlyParticleSim`）保持 100% 零引擎以供毫秒级 Node 单测；
   - 渲染组件直接面向 Cocos Creator 3.8 API：修正 `Layers.Enum.UI_2D`、全屏 `Widget`、顶层 `Layer_InputShield`、真实接入 `forgeMaskHost`/`forgeContent`/`forgePanel`、`ForgeComponent` 构造器引用缓存、修复 `SpriteSlotBinder` 与 `GuideCutoutOverlay` 脏绘、裁剪掉禁用模块 `Sorting2D` 与 `TransformOwnership`。
3. **合并 `UIManager` 并建立唯一 `FrameScheduler`**
   - 撤掉 `ui-manager.ts` + 5 个 `window-*.ts` 过程包，合并为 `UIManager` + `PopupQueue` 两个内聚类；补齐单调场景号、重复打开去重、统一模态栈重算、过渡动画由 `ClockDriver` 驱动。
   - 用统一 `FrameScheduler`（`update` → `layout` → `endOfFrame`）替代全框架分散的 7 套帧回调机制。
4. **重写 `kits/simulation` 算法与命名**
   - 解决 `SimClock` 与 `SimulationClock` 重名混乱（改名 `FixedStepClock` 与 `DiscreteEventClock`）；
   - `DiscreteEventClock` 换用索引最小堆 + 暂停组独立队列并修复浮点 ULP 崩溃；`WaypointGraph` 换用 Dijkstra / A\*；`gridRoute` 换用曼哈顿 A\* + `Int32Array`；`work-queue.ts` 封装为环形队列类或移除。
5. **大瘦身并统一商业化、渠道、音频与网络层**
   - 直接删除 `pal-channel-sdk.ts` 转发壳、`sdk-{invocation,operations,scheduling}.ts` 过程包、全部重复命名别名、硬编码 `'咔嗞饼干'`、`migu-android.cjs`、`MiguPaymentOptions`。
   - 统一一套 `PlatformId`、一套 `AdManager`（隐私+前台超时+展示期静音+Banner 互斥）、一套 `IapCoordinator`（持久化 `channelToken`/`ackPending`+强制服务端验单+单笔隔离）、一套 `HapticsController`（从 `QualityManager` 拆出并修复环形缓冲与 30FPS 升档死锁）、一套带退避重试与校验的 `TelemetryQueue`。
   - 渠道特色能力与二进制版 `HotUpdate`（`Uint8Array` + SHA-256 + 路径白名单 + 旧包 GC）移出核心 `main` 包改为可选 `@forge/kits/*`。
   - 修复 `AudioEngine` 双后端并发硬限、打断防风暴、冷加载释放顺序及 `HttpClient` 抖音 `dataType: 'string'` 与错误 `cause` 保留。
6. **统一工具链与唯一 UI 绑定方案**
   - 淘汰多余的绑定机制（仅保留单一 `ForgeView` 体系，删除 `ForgeBoundView`、`node-bindings.mjs`、`project-artifacts.mjs` 及未使用的 `ui-blueprints` 管线，并自动推导 `imports`）。
   - 用共享的 `ts-workspace.mjs`（单次 `ts.Program` + `TypeChecker`）和 `cocos-prefab-graph.mjs`（统一嵌套/Variant 解析）替换 5 处各自为战的解析器；抽离统一 `assetdb-sync.mjs` 修复 MCP 约定与 `.meta` 保护；`native-package-audit.mjs` 改流式 ZIP 读取；修复 `hooks.cjs` 多平台映射、`build-output-audit.mjs` MD5 缓存审计、`luban.mjs` `.NET` 前滚与旧 JSON 清理、`test-loader.mjs` 编译器对齐及 `cli.mjs` 原生 `parseArgs`。
7. **建立与模块匹配的自动化测试基线**
   - 新增 `tsconfig.test.json` 纳入 `npm run typecheck`，为重塑后的每一层核心模块补齐确定性单测（覆盖本次审查发现的全部 P0/P1 边界与回归场景），杜绝“门禁全绿但核心零测”的假安全感。
