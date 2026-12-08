# 面向 AI 高效可靠开发的 Forge 架构与性能审查

**审查模型**　OpenAI Codex（GPT-6）

**审查日期**　2026 年 12 月 8 日

**审查基线**　YZForge-Cocos，Cocos Creator 3.8.8，`master` 提交 `ae4a922f9372e4bdcfb263c717bba8049d868184`。本轮框架修改的父提交为 `b7a09c8`。

**优化目标**　让 AI 拿到功能需求后，能定位该改的业务代码，用尽量少的改动完成实现，在提交前发现接线和生命周期错误。运行成本用实际加载、存储访问和布局计算次数衡量。

现有商店的业务规则已经能在纯 TypeScript 中独立验证。投入产出最高的架构改动，是让每个页面在自己的目录声明依赖，由框架负责注册、异步准备和复用。商店同时涉及 Prefab、配表、订单和窗口缓存，适合作为第一个改造样板。使用真实支付、共享存档或原生热更新的产品，还应优先处理下文三项可能影响已交付数据的问题。

## 页面注册和生命周期

### 商店接错 Prefab 仍能通过静态检查

在内存中只改商店注册的一行，把 `LobbyAssets.shopPrefab` 换成 `LobbyAssets.homePrefab`。两个资源都存在，类型也都是 `Prefab`。项目 TypeScript 检查和 `forge check` 均返回零诊断。打开时，工厂才会检查根节点上是否挂了 `LobbyShopPopup`。现有 `forge bind` 已经能识别 Prefab 根组件，这份信息可以直接用于注册校验。[商店注册](assets/code/lobby/LobbyModuleEntry.ts#L62) · [根组件识别](tools/forge/prefab-bindings.mjs#L148) · [运行时检查](assets/forge/runtime/cocos-bridge.ts#L215)

建议增加切片内的 `definePage` 声明，引用页面键、视图类、配表和缓存策略。生成工具根据实际 Prefab 根组件确定资源，有多个候选时由声明指定。每个业务分包生成自己的注册代码，主包通过轻量页面键导航。验收时故意把商店接到主页，`forge check` 应在启动 Creator 前给出页面键、注册文件、实际 Prefab 和预期根组件。

资源键还有一个相关问题。在内存后端中，同时请求同 ID、不同分包和类型的两个资源，一个是 Prefab，一个是 JSON。缓存只加载了 Prefab，第二个请求以及后续 `getSync` 都拿到了它。建议在生成时校验同一逻辑 ID 对应的分包、路径和类型，动态注册也在入口核对一次。验收应同时覆盖并发加载和缓存命中。[资源键定义](assets/forge/core/contracts-services.ts#L12) · [缓存查找](assets/forge/runtime/asset-cache.ts#L157)

### 复用的窗口会带回上次的配表和旧实现

按商店现有写法，在 `createView` 里解析配表，再以 `keepOne` 缓存窗口。模拟旧表被释放、再次打开时加载新版，底层两次加载的价格是 **30、45**，两次挂载读到的价格却是 **30、30**。另一个独立复现中，用同一 `ViewKey` 注销 A 后注册 B，两次实际挂载的都是 A。当前池按页面 ID 取回整个视图实例，注销只移除了注册表条目。[商店依赖注入](assets/code/lobby/LobbyModuleEntry.ts#L64) · [窗口出池](assets/forge/runtime/window-opening.ts#L107) · [注销注册](assets/forge/runtime/window-stack-state.ts#L174)

建议让节点、组件和 Prefab 租约跟随创建它们的注册实例。参数、配表和本次订阅在每次打开时交给视图。注销时清理该注册的空闲节点，仍在退场的旧节点结束后直接销毁。验收应观察到第二次挂载读到 45，重新注册后执行 B，同时保留同一注册正常复用节点的收益。[关闭与归池](assets/forge/runtime/window-closing.ts#L165)

### 异步绑定失败后页面仍会进入可交互状态

把商店回调改成返回拒绝 Promise 的 `async onBind()`，TypeScript 和 `forge check` 都接受这种写法。在内存窗口宿主中，挂载回调异步报错后，窗口仍显示为 `active`，管理器的 `onError` 没有收到异常，进程收到了未处理的 Promise 拒绝。Cocos 视图和窗口管理器都以同步方式调用挂载回调。[Cocos 绑定调用](assets/forge/runtime/cocos-bridge.ts#L153) · [窗口挂载](assets/forge/runtime/window-opening.ts#L281)

建议扩展已有的 `prepare`，让它针对每次打开返回有类型的数据，成功后交给同步 `onBind`。准备失败应让 `open()` 返回 `failed`。准备期间关闭页面应得到 `cancelled`，晚到的结果应由该次会话释放。静态检查应直接标出误写的 `async onBind`，并指明异步代码的入口。对应的回归用例应覆盖首次打开、复用以及关闭后加载才完成三条路径。[现有视图契约](assets/forge/core/contracts-assets-ui.ts#L147)

## 让 AI 直接实现一个业务需求

以「商店首购双倍」为例，首购判定、奖励和订单收据应由 `AccountStore` 在同一次账本事务中提交。建议购买入口接收订单号和商品对象，从商品读取价格与奖励。当前接口把价格和奖励作为相邻的两个 `number` 传递，调用方交换两者也能编译。商店 ViewModel 负责首购文案和按钮状态，视图负责显示与点击。[购买调用](assets/code/lobby/shop/LobbyShopViewModel.ts#L54) · [账户入账](assets/code/lobby/account/AccountStore.ts#L76)

第一笔订单应获得双倍奖励，第二笔不同订单应获得普通奖励。重试已成功的订单时余额应与重试前一致，重启后仍应识别已用的首购资格。现有商店测试已经覆盖普通购买、重启和订单重试，适合就近扩展。审查时独立运行 `node --import ./tools/forge/register-tests.mjs --test tests/starter-slices.test.ts`，该文件的 4 项用例全部通过，Node 报告耗时约 0.84 秒。[商店及重试用例](tests/starter-slices.test.ts#L100)

建议按功能复杂度选择代码结构。只有展示和关闭的弹窗可直接写 View。有交互推导时引入 ViewModel，共享或持久化的数据放进 Store。再为现有 CLI 增加查询入口，例如 `forge explain lobby.shop-popup`，通过同一份页面声明输出手写源码、生成的绑定、源 Prefab、配表和关联测试。`definePage` 和 `forge explain` 都是本轮建议新增的接口。[已有 Forge 子命令](tools/forge/cli.mjs#L30)

## 分包与运行性能

**独立战斗入口会加载大厅代码包。** 隔离运行 `GameRoot` 的战斗装配时，记录到 `code-battle` 与 `code-lobby` 两次代码包请求。模拟大厅包加载失败，战斗也无法注册。原因是账户结算由大厅入口提供。建议将账户和结算归到游戏级共享业务代码，由启动层向战斗注入现有 `settleBattle`。验收时从冷状态直达战斗，大厅包不可用也应能进入并完成一次结算，同时用构建产物记录账户代码移入主包的字节变化。[启动装配](assets/boot/GameRoot.ts#L171) · [大厅持有账户](assets/code/lobby/LobbyModuleEntry.ts#L25)

**可变高度列表改一个标签会重测全部元素。** 保持第 0 项的键和高度相同，只改文字。100 项列表调用高度函数 100 次，10,000 项调用 10,000 次，两组都只重新绑定了 1 个可见单元。几何层已有每项高度缓存。建议只测改动项，高度相同时直接重绑该单元，尺寸确实变化时再更新受影响的布局。验收目标是万项列表改一个可见标签只测量 1 次、绑定 1 次。[单项更新](assets/forge/runtime/virtual-list.ts#L435) · [高度缓存](assets/forge/runtime/virtual-list-layout.ts#L58)

另外两项适合用后端调用数回归。小游戏内存适配器实验中，首次发放战斗奖励调用 `getStorageInfoSync` 8 次，启用每日免费红点观察时为 12 次，可从重复的缺键查询着手。图片大于空闲缓存预算时，同一槽位连续绑定同一张图会物理加载 2 次。可让相同资源的有效租约在重绑时继续使用，同时验收更换资源或销毁所有者能如期释放。[小游戏存储边界](assets/forge/core/storage-envelope.ts#L32) · [图片槽位重绑](assets/forge/runtime/sprite-slot.ts#L33)

## 发布前优先处理的三项数据问题

| 场景                             | 已复现的结果                                                                                                                                    | 修复验收                                                                                                                                                                                                                                                 |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内购旧订单恢复                   | 旧版在本地取消的订单，新版恢复时收到服务端有效且收款人匹配的确认，仍按本地取消终态处理。平台票据得到确认，钱包没有发奖。                        | 对这种旧记录支持一次幂等补发。奖励与收据落盘后再确认票据，重启重试得到相同余额。[恢复分支](assets/forge/runtime/iap-recovery.ts#L258)                                                                                                                    |
| 多个 JavaScript 运行环境共用存档 | 两个运行环境先打开同一钱包，再顺序存入 10 和 20。两笔都报告提交成功，重开余额为 20，预期为 30。进程内的协调器和内存快照无法协调另一个运行环境。 | 共用存档时采用单一写入者，或由后端提供带版本检查的原子提交。用两个独立运行环境验证余额 30、两张收据均可查，重试任何一笔均不重复入账。[协调器作用域](assets/forge/core/storage.ts#L59) · [按内存快照计算余额](assets/forge/core/storage-receipts.ts#L271) |
| 原生热更新并发激活               | 两个校验器处理同一发布 ID 的不同内容。落后的任务在发现版本已被替代前就覆盖了资源，随后返回 `superseded`。下次启动校验失败并触发回滚。           | 每次下载写入隔离的临时目录，取得发布权并校验后再发布。过期任务结束后，已激活清单和文件仍应匹配，重启可继续使用该版本。[写入与版本检查](assets/forge/runtime/pal-native.ts#L382)                                                                          |

## 其他已复现的边界问题

- **广告关闭。** 自定义广告适配器在展示后等待中止信号才结束，`GameSdk.close()` 会持续等待。显式关闭应通知这类操作退出并完成清理，超时后的全屏互斥仍须保留。[广告中止路径](assets/forge/runtime/rewarded-ads.ts#L121) · [SDK 关闭](assets/forge/runtime/sdk-operations.ts#L72)
- **嵌套 Prefab。** 构建目标索引后才追加 `mountedChildren`。后续覆盖引用这些新增节点时可能查不到目标。验收应覆盖嵌套实例中新挂子节点再被引用的情况。[Prefab 展开与索引](tools/forge/prefab-graph.mjs#L52)
- **网格滚动对齐。** 可变高度多列网格按整行高度计算 `scrollToIndex` 的居中与末端偏移。目标是同一行较短单元时会偏离。验收以目标单元在视口中的实际位置为准。[偏移计算](assets/forge/runtime/virtual-list-layout.ts#L142)
- **红点销毁。** 注册或节点绑定由外部 Scope 持有时，销毁红点引擎后仍可留下活跃观察。引擎与外部所有者任一结束都应解除对应观察，之后修改信号应产生零次节点更新。[节点订阅](assets/forge/core/red-dot.ts#L283) · [引擎销毁](assets/forge/core/red-dot.ts#L320)
- **模拟时钟。** 某组暂停期间全局时间继续前进，此时 `clear()` 清空暂停记录，组时间随即跳变。验收时同时观察清空后的待处理事件数和暂停组的逻辑时间。[组时间定义](assets/forge/kits/simulation/clock.ts#L22) · [清空实现](assets/forge/kits/simulation/clock.ts#L94)
- **已安装热更新清单损坏。** 再次处理同一发布 ID 时，本地清单 JSON 损坏会让 Promise 以 `SyntaxError` 拒绝。应通过既有的 `failed` 结果返回诊断，使启动流程能处理恢复。[清单读取](assets/forge/runtime/pal-native.ts#L332)

## 回归基线和实施顺序

本提交的 `npm run verify` 通过了 ESLint、Prettier、Forge 检查、TypeScript 和 55 项 Node 测试。Creator 3.8.8 的 Bootstrap 预览也通过了帧调度、模态输入、冷导航、收获结算以及大厅视图注册失败后的独立战斗用例。上述分包故障实验针对更早的「大厅代码包加载失败」阶段。升级已有业务时还需核对公共入口，本次提交已将渠道、商业化和原生能力分别导出到 `@forge/runtime/channels`、`@forge/runtime/commerce` 和 `@forge/runtime/native`。[验证脚本](package.json#L29) · [预览用例](tools/forge/preview-smoke.mjs#L309) · [模块入口](import-map.json#L6)

1. 使用支付、共享存档和热更新的产品，先把三项数据复现固化为回归测试，再修改恢复和提交逻辑。
2. 用商店修通首次打开、关闭、复用和重新注册。随后用同一页面试点声明式注册，并让错误 Prefab 和异步绑定在开发检查阶段报错。
3. 用「首购双倍」走通一次 AI 开发流程，记录手工改动的文件、定位入口和验证命令。用冷战斗的实际分包请求、万项列表的测量次数和小游戏存储访问次数验收性能变化。
