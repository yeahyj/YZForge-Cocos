# YZForge-Cocos 框架复审报告与 AI 友好架构重构建议

- **审查模型**：Gemini 4 Neon（高强度推理模式 / High Effort）
- **审查日期**：2026-12-08
- **审查模式**：`open-code-review-delegate`（委托模式：本地 `ocr` CLI 执行文件筛选与规则解析，当前模型完成全量代码审读、行为影响分析与 Node 实测复现）
- **审查基准**：Git Commit `ae4a922`（当前 `HEAD`）
- **审查视角**：
  1. **严格缺陷审计**：逐文件核验逻辑缺陷、并发/生命周期漏洞、性能回归、平台兼容与工具链问题（所有功能性缺陷均已实测复现，排除误报）。
  2. **独立架构重构思考**：跳出当前项目历史约定，只围绕 **「让 AI 写代码更快、更准、更安全可靠，且在小游戏真机上性能更好」** 给出第一性原理的演进蓝图。

---

## 一、OCR 委托审查覆盖率总览

| 指标               | 数值     | 说明                                                                                                            |
| :----------------- | :------- | :-------------------------------------------------------------------------------------------------------------- |
| `total_files`      | **144**  | 提交 `ae4a922` 涉及的全部变更文件                                                                               |
| `excluded_files`   | **43**   | 由 `ocr delegate preview` 排除（已删除文件、非文本/不支持后缀、默认忽略路径；已作为调用方破坏性影响上下文核查） |
| `reviewable_files` | **101**  | 进入深度审查的全部代码与配置文件                                                                                |
| `reviewed_files`   | **101**  | 逐文件完整审读 diff 与相关上下文                                                                                |
| `skipped_files`    | **0**    | 无跳过文件                                                                                                      |
| `coverage_rate`    | **100%** | 101 / 101                                                                                                       |

**应用的 OCR 规则组**：

- **规则组 1（93 个 `.ts` / `.mjs`）**：逻辑正确性、并发/异步异常处理、生命周期与内存安全、原型安全、重复代码、硬编码、嵌套三元表达式等。
- **规则组 2（7 个 `.json`）**：`forge.config.json`、`import-map.json`、`project-settings/luban/outputs.json`、`project-settings/release/{douyin,wechat}-release.json`、`tsconfig.json`、`tsconfig.test.json` 键名拼写与镜像一致性（全数通过）。
- **规则组 3（1 个 `package.json`）**：新增依赖版本精确锁定（`@types/node: 22.20.7`、`yauzl: 3.4.0`，无 `latest`/`*`）、无重复声明、脚本依赖完备（全数通过）。

---

## 二、已验证缺陷清单（按严重级别分组）

> 以下全部功能性/性能缺陷均已通过 Node 实测复现或对照源码精确核验；已主动排除误报与有意设计行为（如 `IapRecoveryMachine` 对 `cashier.status === 'cancelled'` 保留待服务端核单已有单测保障；`yauzl` 3.4.0 提前 `break` 经实测不会损坏后续条目读取；`GuideCutoutOverlay.draw()` 的早退判断已核验不会跳过 `messageLabel` 更新）。

### High（高危：线上事故风险、核心回归或契约破坏）

#### [H-1] 激励视频展示期间发起弹窗关闭会直接 `video.destroy()` 毁掉正在播放的全屏广告并提前恢复 BGM；且广告位查找丢失 `Object.hasOwn` 存在原型键污染

- **位置**：
  - [rewarded-ads.ts:142-162](assets/forge/runtime/rewarded-ads.ts#L142-L162)
  - [rewarded-ads.ts:248-259](assets/forge/runtime/rewarded-ads.ts#L248-L259)
  - [minigame-adapter.ts:432-434](assets/forge/runtime/minigame-adapter.ts#L432-L434)
- **分类**：`logic / lifecycle / prototype-safety`
- **问题描述**：
  1. 本次重构移除了 `owner.onDispose` 中原有的 `if (!shown)` 守卫，改为无条件执行 `timeout({ status: 'failed', placement, reason: 'owner-disposed' })`；同时把 [minigame-adapter.ts:433](assets/forge/runtime/minigame-adapter.ts#L433) 改为 `if (!presenting || video.destroy) void finish(false, reason)`。
  2. 二者叠加后，当全屏激励视频已经开始播放（`shown === true`）时，如果发起广告的弹窗/页面因切场景或外部事件关闭导致 `owner` 释放，系统会立刻释放音频静音锁（**游戏 BGM 在全屏视频广告上方直接恢复播放**），并经 `waitForDismissal -> dismiss -> operation.abort` 触发 `video.destroy()` **强行销毁玩家正在观看的广告**。
  3. [rewarded-ads.ts:248](assets/forge/runtime/rewarded-ads.ts#L248) 与第 257 行直接使用 `sdk.config.sdk.ads[placement]`，丢失了旧版 `Object.prototype.hasOwnProperty.call` 保护。
- **实测证据**：
  - 广告展示后释放 `owner`：`res = { status: 'failed', placement: 'daily', reason: 'owner-disposed' }`，事件序列 `['audio.hold', 'video.show', 'owner.dispose', 'audio.release', 'video.destroy']`。
  - 传入 `'toString'`：`createRewardedVideoAd({ adUnitId })` 收到的 `typeof adUnitId === 'function'`（`Object.prototype.toString`）。
- **修复建议**：
  - `shown === true` 后，`owner.onDispose` 不应中断正在展示的物理全屏广告与音频挂起锁（应仅解绑调用方回调或等待物理广告关闭后再释放音频与 `videoBusy`）。
  - 广告位读取恢复使用 `Object.hasOwn(sdk.config.sdk.ads, placement)`。

---

#### [H-2] `SpriteSlotBinder.bind()` 重构回归：热命中前无条件先 `clear()`，导致紧 LRU 下自驱逐冷重载与占位图闪烁

- **位置**：[sprite-slot.ts:33-65](assets/forge/runtime/sprite-slot.ts#L33-L65)
- **分类**：`regression / performance / cache`
- **问题描述**：
  - 新版 `bind(key, owner)` 入口无条件调用 `this.clear()`，先将目标节点设为 `placeholderAsset` 并 `dispose()` 旧的 `requestScope`（释放旧资源租约），随后再调用 `this.cache.acquireSync(key, req)`。
  - 当缓存 LRU 预算紧凑（例如 `maxLruBytes: 0` 或剩余预算小于当前贴图字节数）时，对同一个已在用的贴图重新 `bind()`（列表刷新或 `effect` 重跑极常见），`clear()` 会让该资产 `activeLeases` 归零触发立刻驱逐，导致随后的 `acquireSync()` 未命中、退化为冷加载。
  - 即使 LRU 充足，每次热命中也会执行 `setSpriteAsset(placeholder)` → `setSpriteAsset(asset)` 两次写操作，产生无谓渲染状态抖动，违背自身 JSDoc 注释（_"zero placeholder flicker"_）。
- **实测证据**：`maxLruBytes: 0` 下对同一已加载 `AssetKey` 第二次 `bind()`：`{ loads: 2, setHistory: ['PLACEHOLDER', 'tex:ui:a#2'] }`。
- **修复建议**：
  - 同 `key` 且已有活跃租约时直接短路；
  - 否则先用新子作用域尝试 `acquireSync(key, nextReq)`，热命中后再切贴图并释放旧作用域；仅冷未命中路径才切 `placeholderAsset` 并释放旧租约。

---

#### [H-3] `ReceiptStore` 旧归档格式回退引发跨账本键碰撞误报损坏，且在 `AccountStore.canClaimDailyFree()` 响应式 `computed` 中造成同步磁盘读放大

- **位置**：
  - [storage-receipts.ts:131-162](assets/forge/core/storage-receipts.ts#L131-L162)
  - [AccountStore.ts:57-59](assets/code/lobby/account/AccountStore.ts#L57-L59)
  - [LobbyModuleEntry.ts:39-40](assets/code/lobby/LobbyModuleEntry.ts#L39-L40)
- **分类**：`storage-correctness / performance`
- **问题描述**：
  1. `readArchivedReceipt()` 在新格式键 `receipt/<ledger>/<order>` 不存在时会回退读旧点分隔键 `receipt.<ledger>.<order>`。因为 `.` 未转义，两个不同账本的组合 `ledger="events.daily", order="001"` 与 `ledger="events", order="daily.001"` 会映射到完全相同的旧键；由于 `validate` 校验 `value.orderId === orderId` 失败，查询会直接抛出 `FORGE_STORAGE_CORRUPT`。
  2. `AccountStore.canClaimDailyFree()` 改为直接调用 `this.ledger.getReceipt('daily_free:' + dayKey)`，而 [LobbyModuleEntry.ts:39](assets/code/lobby/LobbyModuleEntry.ts#L39) 将其包进全局红点 `computed`。因为 `getReceipt()` 订阅了整个 `ledgerSignal`，**任何无关的钱包变动（战斗结算、购买礼包）都会触发红点 `computed` 重算**，在未领奖状态下每次都穿透到磁盘探测新旧两套双槽（4 次同步读），叠加账本提交自身探测共导致单次结算 **12 次同步存储读**。在微信/抖音小游戏上还会因 `listKeys`/`getStorageInfoSync` 放大主线程卡顿。
- **实测证据**：`settleBattleReward()` 无红点订阅时同步 `getItem` 8 次，挂上 `computed(() => acc.canClaimDailyFree())` 后增至 **12 次**（每次无关结算额外 +4 次同步磁盘读）。
- **修复建议**：
  - `AccountStore` 在账本状态或内存 `Signal` 中缓存 `lastFreeClaimDay`（与回执同一事务提交），`canClaimDailyFree()` 实现 **0 磁盘 I/O**。
  - 取消运行期双格式回退探测（改为启动一次性迁移或在内存中维护已归档键索引）。

---

#### [H-4] `TransactionalPersistStore` 只读路径重放失败写入，且 `dispose()` 越权销毁外部注入的 `PersistStore`

- **位置**：
  - [storage.ts:244-247](assets/forge/core/storage.ts#L244-L247)
  - [storage.ts:302-312](assets/forge/core/storage.ts#L302-L312)
  - [GameRoot.ts:99-152](assets/boot/GameRoot.ts#L99-L152)
- **分类**：`error-handling / lifecycle`
- **问题描述**：
  1. `get()` / `read()` 通过 `private get store()` 访问底层存储，而 `store` getter 每次都会先调用 `this.finishCommit()`。一旦前一次写盘因存储配额满等瞬时错误失败残留 `pending`，后续任意纯只读操作都会重放写盘并抛异常，导致界面连读取现有存档都崩溃。
  2. `TransactionalPersistStore.dispose()` 无条件调用 `this.store.dispose()` 销毁外部注入的 `ordinary`（`PersistStore`）。[GameRoot.ts:99, 152](assets/boot/GameRoot.ts#L99-L152) 将 `persist` 和 `storage` 分别交由 `rootScope.own()` 管理，LIFO 销毁顺序下 `storage` 会提前销毁尚被外部持有的 `persist`。
- **修复建议**：
  - 只读 `get()` / `read()` 应直接从暂存/待提交视图读取，不应驱动写盘重放；
  - 仅在 `TransactionalPersistStore` 自己创建的 `ordinary` 实例上拥有销毁权（`ownsOrdinary` 标记）。

---

#### [H-5] `HotUpdateValidator.stage()` 未保护 `JSON.parse(saved)`，损坏的本地 manifest 直接抛未捕获 `SyntaxError`

- **位置**：[pal-native.ts:332-346](assets/forge/runtime/pal-native.ts#L332-L346)
- **分类**：`error-handling / resilience`
- **问题描述**：
  - `applyManifest()` 契约承诺始终返回结构化 `HotUpdateApplyResult` 而不抛异常，但第 336 行对磁盘读出的 `saved` 未经 `try/catch` 直接执行 `JSON.parse(saved)`。若客户端因断电或半写导致本地 `manifest.json` 损坏，热更流程直接以未捕获 `SyntaxError` 崩溃，无法进入失败/回滚分支。
- **修复建议**：将 `JSON.parse(saved)` 包在 `try/catch` 中，解析失败时按损坏 manifest 返回 `{ status: 'failed', error: ... }`。

---

### Medium（中危：边界行为错误、状态机泄漏与跨平台兼容问题）

#### [M-1] `VirtualListEngine` 在 `onPositionChanged` 中同步强制回写 `contentNode` 位置，破坏 Cocos `ScrollView` 弹性越界

- **位置**：[virtual-list.ts:252-257](assets/forge/runtime/virtual-list.ts#L252-L257), [virtual-list.ts:340-345](assets/forge/runtime/virtual-list.ts#L340-L345)
- **分类**：`ui-behavior / regression`
- **问题描述**：
  - `ae4a922` 将 `onPositionChanged` 中的 `scrollOffset` 改为未 clamp 的 `rawOffset`，并在 `reconcileWindow()` 中一旦检测到 `clamped !== scrollOffset` 就立刻调用 `syncContentPosition()` 强改 `contentNode` 坐标。
  - 实测当 Cocos `ScrollView` 处于顶部/底部弹性越界（如 `originY = 200` 拉至 `y = 160`）时，`VirtualListEngine` 会在 `TRANSFORM_CHANGED` 回调内同步把 `contentNode` 硬拽回 `y = 200`，与原生 `ScrollView` 回弹/下拉刷新逐帧对抗。
- **修复建议**：仅在数据集收缩（`!scrollOnly`）时通过 `syncContentPosition()` 回拉越界位置；滚动回调触发时只对虚拟计算用的 `effectiveOffset` 做 clamp，不强改 `contentNode`。

---

#### [M-2] `UIManager.closeTop()` 无 `targetLayer` 时会取消正在 `preparing` 的根页面

- **位置**：[window-closing.ts:45-46](assets/forge/runtime/window-closing.ts#L45-L46)
- **分类**：`logic / navigation`
- **问题描述**：
  - `closeTop()` 不传 `targetLayer` 时承诺保留唯一根页面（第 46 行 `stack.pageStack.length > 1 || targetLayer === 'page'`），但第 45 行无条件执行 `if (cancelPreparing('page')) return true;`。
  - 实测当 `pageStack` 为空、首个根页面处于 `preparing` 阶段时，调用 `ui.closeTop()` 会返回 `true` 并取消根页面加载，导致页面栈为空。
- **修复建议**：改为 `if ((stack.pageStack.length > 0 || targetLayer === 'page') && cancelPreparing('page')) return true;`。

---

#### [M-3] `tools/forge/generated-assets.mjs` 离线降级判断遗漏 Node `AggregateError`，Windows 下 `localhost` MCP 离线时崩溃

- **位置**：[generated-assets.mjs:41-42](tools/forge/generated-assets.mjs#L41-L42)
- **分类**：`tooling / cross-platform`
- **问题描述**：
  - 第 42 行仅检查 `error.code !== 'ENOENT' && error.cause?.code !== 'ECONNREFUSED'`。
  - 在 Windows + Node 22/25 下，当配置 `host` 为 `"localhost"` 且 Creator 未启动时，`fetch()` 抛出的 `error.cause` 为 `AggregateError`（实测 `cause.code === 'EACCES'`，`cause.errors` 为 `['EACCES', 'ECONNREFUSED']`），导致离线运行 `forge bind` / `forge config` 生成新资产时直接抛错中断，无法走离线 `.meta` 兜底逻辑。
- **修复建议**：增加辅助函数递归检查 `error.cause` 及 `error.cause.errors` 中是否存在 `ECONNREFUSED` / `EACCES` / `ENOTFOUND` / `EHOSTUNREACH`。

---

#### [M-4] `CalendarClock` 构造阶段将未锚定本地日期写入 `notifiedDayKeys`，校准服务器时间后可能永久漏发次日跨天事件

- **位置**：[calendar-clock.ts:45-50](assets/forge/core/calendar-clock.ts#L45-L50)
- **分类**：`logic / time-sync`
- **问题描述**：若玩家本地系统日期超前至“明天”，构造时即把“明天”加入 `notifiedDayKeys`；后续登录调用 `anchorServerTime()` 纠正回“今天”后，真正跨入次日零点时会因为 `notifiedDayKeys` 已含“明天”而永久跳过每日刷新回调。
- **修复建议**：未锚定前的本地初始日不应永久写入已通知集合，或在 `anchorServerTime()` 回调时间向前调整时清理大于新锚定日期的未来键。

---

#### [M-5] `RedDotEngine.bindSignal()` 先改槽位状态再注册释放回调，异常时槽位永久锁死

- **位置**：[red-dot.ts:186-199](assets/forge/core/red-dot.ts#L186-L199)
- **分类**：`error-handling / state-consistency`
- **问题描述**：先修改 `slot.kind = 'signal'` 与 `slot.activeFlag.set(true)`，最后才调用 `(owner ?? this.rootScope).onDispose(release)`。若 `onDispose` 抛出异常，槽位将永久保持占用，后续绑定同键始终报 `FORGE_REDDOT_DUPLICATE`。
- **修复建议**：先完成 `onDispose` 注册（或用 `try/catch` 回滚 `resetSlot(slot)`），再提交槽位状态。

---

#### [M-6] `signals.ts` 事务内新建 `effect()` 读取未提交草稿态且回滚不恢复；`batch()` 二次异常覆盖原始错误

- **位置**：[signals.ts:237-250](assets/forge/core/signals.ts#L237-L250), [signals.ts:465-496](assets/forge/core/signals.ts#L465-L496)
- **分类**：`reactivity / transaction-isolation`
- **问题描述**：
  1. 在 `transaction()` 执行期间调用 `effect()` 会立即同步运行 `node.execute()` 并观察到尚未提交的草稿写值；如果该事务随后回滚，副作用已经对外输出脏状态且不会自动回滚重跑。
  2. `batch()` 的 `finally` 块在 `fn()` 抛错后仍无条件调用 `flushEffects()`，一旦某个 effect 抛错会直接覆盖 `fn()` 的原始业务异常。
- **修复建议**：事务进行期间新建的 `effect` 应延迟到顶层事务提交后再首次执行（或明确禁止事务内创建 `effect`）；`batch()` 捕获 `fn()` 异常时优先保留原异常。

---

#### [M-7] `AudioEngine.bgm()` 冷加载失败未清理 `activeBgm`，导致后续播放同 BGM 状态卡死

- **位置**：[audio.ts:307-320](assets/forge/runtime/audio.ts#L307-L320)
- **分类**：`error-handling / state-machine`
- **问题描述**：`assets.acquire(key, loadScope)` 失败进入 `.catch()` 时仅释放 `loadScope`，未重置 `this.activeBgm`（当 `this.activeBgm?.seq === seq` 时），导致引擎持续认为该曲目正在播放并忽略后续重播请求。
- **修复建议**：`.catch()` 中补充 `if (this.activeBgm?.seq === seq) this.teardownActiveBgm();`。

---

#### [M-8] `DiscreteEventClock.clear()` 未重置 `this.offsets`，暂停组累计偏移污染下一局

- **位置**：[clock.ts:94-98](assets/forge/kits/simulation/clock.ts#L94-L98)
- **分类**：`simulation / state-reset`
- **问题描述**：`clear()` 重置了事件队列、暂停映射与微秒小数余额，却遗漏 `this.offsets.clear()`，导致复用时钟实例开下一局时 `nowFor(group)` 携带上一局的暂停偏移量。
- **修复建议**：在 `clear()` 中补充 `this.offsets.clear()`。

---

#### [M-9] `http.ts` 小游戏请求混传冗余字段，且平台探测顺序 `wx` 先于 `tt`

- **位置**：[http.ts:426-431](assets/forge/runtime/http.ts#L426-L431), [http.ts:463-467](assets/forge/runtime/http.ts#L463-L467)
- **分类**：`platform-compat`
- **问题描述**：
  1. `api.request({ ...request, data: request.body, header: request.headers, ... })` 将原始 `headers`/`body` 与平台键 `header`/`data` 同时透传给小游戏宿主 API。
  2. `createPlatformHttpTransport()` 先判断 `host.wx?.request` 再判断 `host.tt?.request`。在抖音小游戏存在 `wx` 兼容垫片的环境下会误判为微信分支，发送 `dataType: 'text'`（抖音期望 `'string'`）。
- **修复建议**：显式只传 `url` / `method` / `data` / `header` / `timeout` 等标准字段；先检测 `host.tt?.request`，再检测 `host.wx?.request`。

---

### Low（低危：OCR 代码风格与可维护性规范项）

#### [L-1] 三处嵌套三元表达式（违反 OCR 规则组 1“禁止嵌套三元表达式”）

- **位置**：
  - [window-opening.ts:347](assets/forge/runtime/window-opening.ts#L347)
  - [window-closing.ts:185-189](assets/forge/runtime/window-closing.ts#L185-L189)
  - [pal-native.ts:304-308](assets/forge/runtime/pal-native.ts#L304-L308)
- **分类**：`maintainability / ocr-rule`
- **建议**：抽成具名映射函数或 `switch`，提高可读性。

---

### 附录：仓库既有（非本次提交引入）但需同步清理的隐患

- `settings/v2/packages/engine.json` 未启用 `sorting-2d`，导致 [cocos-bridge.ts](assets/forge/runtime/cocos-bridge.ts#L60-L92) 中 `assignWindowSortingOnce` 在真机找不到 `Sorting2D` 而静默失效。
- `tools/forge/channels/douyin-entry.cjs` 尚未挂载到 `extensions/forge-release/dist/hooks.cjs` 构建钩子。
- `QualityManager` 采样环形缓冲区存在下标计算缺陷（越界/未满窗口统计偏差）。

---

## 三、重大行为与接口变更影响分析（Material Behavior & Interface Changes）

> 本节独立于缺陷清单与覆盖率统计，列出 `ae4a922` 的所有破坏性接口、行为与工具链变更，便于调用方与 CI 管线同步适配。

| 模块                   | 变更前                                                                                                                                                      | 变更后                                                                                                                                                                                                                     | 关键文件                                                                                                                                                                                  |
| :--------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **路径别名（破坏性）** | `import-map.json` / `tsconfig.json` 提供 `@forge/*`、`@code/*` 通配符                                                                                       | **移除通配符**，改为显式子入口 `@forge/runtime/{channels,commerce,native}`；深层路径导入全部报错                                                                                                                           | [import-map.json](import-map.json#L2-L16), [tsconfig.json](tsconfig.json#L10-L24)                                                                                                         |
| **Core 与 Simulation** | `SimClock` / `SimulationClock`；`Scope` 含 `stopAnimation`/`returnToPool`/`holdLease`；`AssetKey<T>` 带 `__assetType`；`TransactionalPersistStore` 可 `new` | 重命名为 `FixedStepClock` / `DiscreteEventClock`；`Scope` 精简移除三方法；`AssetKey<K extends AssetKind>` 改为 `AssetTypeMap` 模块扩展；`TransactionalPersistStore` 仅允许 `open()`，`ReceiptStore` 仅导出类型             | [contracts-assets-ui.ts](assets/forge/core/contracts-assets-ui.ts), [storage.ts](assets/forge/core/storage.ts), [clock.ts](assets/forge/kits/simulation/clock.ts)                         |
| **SDK / IAP / 热更**   | `GameSdk` 含顶层平铺别名及 `payments`；`showRewarded` 抛 `SdkError`；热更用 `string`                                                                        | 移除平铺别名与米谷渠道，新增必选 `services: { clock, audio? }`；支付改由 `createPurchases()` 创建；`showRewarded` 返回 `RewardedAdOutcome`；`HotUpdateFsAdapter` 改为 `Uint8Array` + 必选 `digest()` 并新增 `'superseded'` | [pal-channel-sdk.ts](assets/forge/runtime/pal-channel-sdk.ts), [channel-sdk-session.ts](assets/forge/runtime/channel-sdk-session.ts), [pal-native.ts](assets/forge/runtime/pal-native.ts) |
| **UI 视图与返回键**    | `createCocosPrefabViewFactory` 缺脚本自动 `addComponent`；`onViewTick` 挂 `BEFORE_DRAW`；`preparing` 阶段忽略返回键                                         | 缺根脚本直接抛 `FORGE_PREFAB_VIEW_ROOT` 并销毁节点；`onViewTick` 改挂 `AFTER_UPDATE`；`preparing` 支持返回键/`closeTop`/`closeView` 取消；删除 `ForgeBoundView`、`MockRuntimeNode` 移出 `assets/forge`                     | [cocos-bridge.ts](assets/forge/runtime/cocos-bridge.ts#L190-L236), [window-opening.ts](assets/forge/runtime/window-opening.ts#L321-L350)                                                  |
| **CLI 与资产管线**     | `forge bind --prefab ...` 单文件生成；提供 `blueprint-*`/`creator-roundtrip`；Luban 改表自动调 MCP 刷新                                                     | 移除 `blueprint-*`/`creator-roundtrip` 及 `bind` 单文件参数（仅项目级自动扫描生成）；`forge check` 强制校验 `gameBindings`；Luban 产出移动/删除（`reconcileOutputs`）强依赖在线 Creator MCP                                | [cli.mjs](tools/forge/cli.mjs#L1-L260), [view-bindings.mjs](tools/forge/view-bindings.mjs), [luban-outputs.mjs](tools/forge/luban-outputs.mjs)                                            |

---

## 四、跳出当前约定：面向「AI 写得快、写得准、性能拉满」的框架重构建议

如果彻底不考虑历史兼容与既有规范约束，只从第一性原理出发，设计一个**让 AI（以及人类开发者）能最快、最稳落地游戏功能，同时在 Cocos Creator 3.8.8 与微信/抖音小游戏上具备极致性能**的框架，当前架构存在 **5 个核心摩擦点**，建议按以下 **6 个方向** 演进。

### 1. 诊断：当前框架为什么会拖慢 AI 编写速度并放大出错率？

1. **高扇出仪式感（加 1 个小弹窗要同步改 6~8 个文件）**
   - 实现一个仅有两个按钮的 [LobbyShopPopup](assets/code/lobby/shop/LobbyShopPopup.ts)，需要横跨 `lobby-contract.ts`、`LobbyShopViewModel.ts`、`LobbyShopPopup.ts`、`LobbyShopPopupBinding.ts`、`LobbyModuleEntry.ts`、`LobbyShopPopup.prefab`（填 3 个角色属性）与配置映射。
   - **对 AI 的负面影响**：上下文被切碎，极易遗漏一处接线（如忘记 `attachDeps`、漏配角色属性或忘记注册），被迫消耗多轮修错循环。
2. **多位置参数 & 两阶段隐式状态机**
   - 例如 `new GameSdk(config, runtime, owner, platformAdapter, services, integrations, privacy)`（**7 个位置参数**），以及所有 View 都要手写 `private deps?: XxxDeps` + `attachDeps()` + 运行期 `forgeInvariant(this.deps !== undefined)`。
   - **对 AI 的负面影响**：AI 对**具名对象参数 + 编译期类型推导**的首遍准确率接近 100%，但对多位置参数顺序和“构造后必须再调一次初始化方法”最容易写错。
3. **为了“纯 Node 跑 UI 单测”引入过重的 `NodeHostAdapter<TNode>` 抽象层**
   - `UIManager`、`VirtualList`、`ToastQueue`、`FlyRewardLayer`、`SpriteSlotBinder`、`RedDotEngine` 全部被包在一层自创的 `NodeHostAdapter<TNode>` 里，迫使仓库长期维护 `cocos-bridge.ts` 和 `memory-node-host.ts` 两套节点语义。
   - **双输后果**：
     - 对 AI：看到的是框架私有方言（`PooledOverlayHost` / `VirtualListHost` / `host.setInputBlocked`），而不是标准 Cocos 3.8 API，理解与修改成本翻倍；
     - 对性能与体验：`VirtualList` 脱离原生 `ScrollView` 硬写坐标造成弹性越界冲突，滚动热路径频繁 `new Set` / `Array.from` 产生 GC，且每帧多一层适配器间接调用。
4. **“门禁强制、运行期没用”的虚假约束与未接通半成品**
   - 门禁强制每个 Prefab 绑定 `forgeMaskHost`、`forgeContent`、`forgePanel`，但 `ForgeView` 运行期并未消费前两者，连默认弹窗动效也仍是缩放根节点（把遮罩一起缩放）。
   - `engine.json` 关闭了 `sorting-2d`、`douyin-entry.cjs` 未接钩子等“写了但未启用”的半成品会误导 AI 基于错误前提编写业务代码。
5. **“必须先在编辑器拖 Prefab 再生成代码”的单向阻塞**
   - AI 做新功能时无法独立闭环：代码继承 `*Binding.ts`，而 `*Binding.ts` 强依赖已存在的 `.prefab` 节点树与脚本挂载，导致每次新页面都要中断等待手工操作编辑器。

---

### 2. 下一代 AI-Native + 高性能框架的 6 项重构蓝图

#### 方向一：声明式单点定义（把“改 7 个文件”压缩到“改 1~2 个文件”）

用 `defineView` / `definePopup` 统一 `ViewKey`、Prefab 资产、Luban 预加载表、缓存策略与强类型上下文注入，彻底消灭 `attachDeps()` 与重复注册胶水：

```ts
// 声明即注册契约：参数类型、返回值类型、Luban 表、应用上下文全部自动推导
export const ShopPopup = definePopup<void, void>()({
    id: 'lobby.shop',
    prefab: LobbyAssets.shopPrefab,
    tables: { shop: TbShopItems },      // 框架自动按分包懒加载并缓存解析后的表实例
    cache: 'keepOne',
    component: LobbyShopPopup,
});

// View 内直接通过强类型 session.ctx 取服务与配表，零 private deps? / attachDeps()
export class LobbyShopPopup extends LobbyShopPopupBinding<typeof ShopPopup> {
    protected override onBind(session: ViewSession<typeof ShopPopup>): void {
        const { account, toasts, tables } = session.ctx;
        ...
    }
}
```

- **取消一刀切的 `ViewModel` 强制拆分**：简单弹窗/纯展示页直接 `Store + signal + View`（1 个文件搞定）；只有包含复杂状态机/玩法循环/数值公式的模块才抽独立纯 TS `Model`/`Session` 做 Node 单测。

#### 方向二：全框架统一「具名 Options 对象 + 判别联合返回 + 构造即就绪」

- 凡超过 2 个参数的构造/工厂函数，一律改为具名配置对象（如 `await GameSdk.create({ config, runtime, owner, adapter, clock, audio, privacy })`、`createAssetCache({ driver, maxLruBytes, telemetry })`）。
- 消灭“先 `new` 再 `initialize()` / `attachDeps()`”的半初始化对象：同步资源在构造函数内一次给齐，异步初始化用 `static async create(...)` 返回即用实例。
- 业务与平台接口统一返回判别联合 `{ ok: true, value } | { ok: false, code, reason }`，让 TypeScript 控制流收窄直接引导 AI 穷举所有分支。

#### 方向三：砍掉 `NodeHostAdapter<TNode>`，确立「0 引擎纯逻辑 Core + 薄原生 Cocos Runtime」

- **Node 秒级单测边界**：专注测 `Signal`、原子账本、红点 DAG、状态机、数值/模拟套件、列表几何计算（`VirtualListGeometry`）——100% 零引擎依赖。
- **Cocos Runtime 直接写原生 API**：`UIManager`、`VirtualList`、`SpriteSlot`、`ToastQueue`、`GuideCutoutOverlay` 直接面向 `cc.Node` / `cc.Widget` / `cc.ScrollView` / `cc.Sprite` / `cc.UIOpacity` 实现。
  - 删除 `NodeHostAdapter` 及 `MockRuntimeNode` 双重抽象（Runtime 代码量立减约 30%~40%）；
  - AI 编写和修改 UI 基础设施时完全使用标准 Cocos 3.8 语法，所写即所见；
  - UI 真机/渲染集成验证直接复用并扩充现有的 [preview-smoke.mjs](tools/forge/preview-smoke.mjs)（真实 Creator 预览 + Headless Chrome 自动化验收），彻底告别“Mock 全绿、真机翻车”。

#### 方向四：打通「AI 一键生成 UI Prefab 骨架 + 真实有效的 Binding」双向闭环

- **去伪存真**：把 `ForgeView` 的缩放/淡入淡出动效真正绑定到 `forgePanel`（全屏遮罩独立不动），并删除运行期无实际用途的 `forgeMaskHost` / `forgeContent` 冗余检查。
- **提供 AI 可直接调用的 UI 脚手架命令**（如 `npm run forge -- ui-scaffold`）：AI 输出一份精简节点描述（前缀 + 布局 + 文本/按钮），由脚本经 Creator MCP 自动生成 `.prefab`、挂载组件并立刻跑 `forge bind` 生成 `*Binding.ts`。让 AI 能一条龙交付 **Prefab + Binding + 业务逻辑 + 自动化测试**。

#### 方向五：小游戏极致性能改造（零隐蔽同步 I/O + 零热路径 GC + 渲染对齐）

- **持久化零热路径读盘**：
  - `ReceiptStore` 维护内存回执索引（或启动单次加载归档清单），让 `getReceipt()` 与红点 `computed` 彻底实现 **0 次同步磁盘读取**；
  - 去除运行期旧点分隔归档双槽探测（改启动一次性迁移），消除微信/抖音 `getStorageInfoSync()` 阻塞。
- **列表与贴图零 GC / 零闪烁**：
  - `VirtualList` 复用持久化 `Set` 与缓存数组消除每帧滚动分配；尊重 `ScrollView` 原生弹性越界，仅在数据源变化时 clamp；
  - `SpriteSlotBinder` 实现同 key 幂等短路 + 先 `acquireSync` 再释放旧租约。
- **渲染与包体优化**：
  - 明确决策 `Sorting2D`（需要就在 `engine.json` 真正开启 `sorting-2d`，不需要就删除死代码 `assignWindowSortingOnce`）；
  - **坚决保留并强化现有最大亮点**：粗粒度分包（`main` / `lobby` / `battle`）+ Luban 按资源分包懒加载，确保微信/抖音首包 4MB 预算长期健康。

#### 方向六：门禁从“繁琐规则墙”升级为“5 条硬红线 + `--fix` 自愈闭环”

- **去掉人为制造摩擦的软性束缚**：取消僵硬的 500 行单文件一刀切（避免逼出碎片文件）、取消对简单界面强拆空壳 `ViewModel`、取消未消费字段的强校验。
- **只守真正防止线上事故的 5 条铁律**，并在 `forge check` 诊断中输出可直接执行的 `fixCommand` 或提供 `--fix` 自动修复（如自动同步 `import-map` / `tsconfig`、自动更新 `AssetKey` 与 Luban 清单）：
  1. `core` 层 100% 零引擎依赖；
  2. 粗粒度业务分包之间零跨包直接导入；
  3. 经济资产与发奖必走原子幂等账本；
  4. 所有事件监听、定时器、异步请求与资源租约必归属明确 `Scope`；
  5. Luban 严格导表 + Prefab 绑定存在性 + 小游戏分包体积预算校验。

---

## 五、推荐落地顺序

| 阶段                              | 目标                                                                                                                                                             | 预计收益                                                                                           |
| :-------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **Phase 1（立即修 Bug）**         | 修复本文第二部分全部 **5 项 High + 9 项 Medium** 缺陷，补齐对应单测回归用例                                                                                      | 消除广告被毁、贴图自驱逐、磁盘读放大、离线构建失败等线上与开发阻塞                                 |
| **Phase 2（性能与真机对齐）**     | `ReceiptStore` 内存索引化、`AccountStore` 红点零 I/O、`VirtualList` 零 GC 与 `ScrollView` 兼容、清理 `Sorting2D`/`douyin-entry`/`QualityManager` 半成品          | 显著降低小游戏主线程卡顿与 GC，打通真机一致体验                                                    |
| **Phase 3（AI-Native 体验升级）** | 引入 `defineView`/`definePopup` 声明式注册与 `session.ctx`、改造多位置参数为具名 Options、剥离 `NodeHostAdapter`、上线 `forge ui-scaffold` + `forge check --fix` | 新增一个业务切片从“改 7 个文件 + 手工拖节点”降为“1~2 个文件 + 一键生成验收”，AI 首遍成功率大幅提升 |
