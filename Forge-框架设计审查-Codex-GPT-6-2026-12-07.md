# Forge 框架设计审查

**审查模型**　OpenAI Codex（GPT-6）

**审查基线**　2026 年 12 月 7 日，`b7a09c8508def8d3e8059e4ce8a67bab67675611`。以供多个游戏复用的 Cocos Creator 3.8.8 标准模板为目标，按职责归属、业务接入和可测试性取舍。

按这个项目的目标从零设计，我会用无引擎依赖的 `@forge/core` 承载状态、时间与账本机制，用 `@forge/runtime` 对接 Cocos 的窗口和资源，把玩法与经济规则放在业务包，在 `GameRoot` 显式装配所选渠道。

现有业务切片接近这个目标。需要重设计的是决定一局何时结算、一个窗口何时接管输入、一笔渠道订单何时完成的公共接口。当前实现把其中一些决定交给了页面回调、分散的窗口操作和 SDK 调用者。添加第二个玩法入口或第二个支付渠道时，开发者就要再理解一遍这些隐含规则。

## 用一局果园说明业务边界

当前战斗页在点击结算时调用 `session.finish(vm.buildResult())`。大厅页等待 `ui.open()` 的返回值，先检查自己的 `session.scope`，再让大厅 ViewModel 调用 `AccountStore.settleBattleReward()`。这意味着“完成一局”和“发这局的金币”由两个页面接力。未来若从活动页进入同一玩法，活动页也得知道大厅做过什么。这是今天的调用关系给第二个入口带来的设计负担。[战斗页提交结果](assets/code/battle/stage/BattleStagePage.ts#L50) · [大厅接收结果](assets/code/lobby/home/LobbyHomePage.ts#L49) · [实际入账](assets/code/lobby/home/LobbyHomeViewModel.ts#L23)

我会让战斗 ViewModel 提交本局结果，让账户业务拥有最终账本。共享契约只需声明一个接受 `BattleStageResult` 的结算函数。账户所属业务包在安装时提供实现，战斗模块装配时注入它。`AccountStore` 按 `runId` 幂等入账，提交成功后页面才结束会话。窗口返回值仍适合驱动提示、跳转和选项选择。这样保留两大业务包的隔离，也省掉了一个全局事件总线或转发服务的需求。[已有结果契约](assets/code/shared/contracts/battle-contract.ts#L11) · [已有幂等结算入口](assets/code/lobby/account/AccountStore.ts#L125)

```mermaid
flowchart LR
    Entry[大厅或活动页] -->|打开玩法| Battle[战斗页与 ViewModel]
    Battle -->|提交带 runId 的结算结果| Account[AccountStore]
    Account -->|提交余额与收据| Ledger[事务账本]
    Ledger -->|发布已提交余额| Wallet[余额 Signal]
    Wallet -->|订阅| Display[当前显示余额的页面]
    Account -->|返回提交结果| Battle
    Battle -->|结束窗口| Nav[UIManager]
```

## 值得保留的骨架

- **四根目录、粗粒度分包和类型化跨包契约。** 大厅凭 `BattleStagePageKey` 和参数就能进入玩法，启动层可以懒装分包。这正好对应小游戏首屏加载和独立开发玩法的需要。框架只提供导航和数据传递，商品、奖励规则继续属于业务包。[分包配置](forge.config.json#L2) · [关卡契约](assets/code/shared/contracts/battle-contract.ts#L17) · [启动装配](assets/boot/GameRoot.ts#L157)
- **有业务状态的切片采用 Store → ViewModel → Binding。** Store 做业务决定，ViewModel 把状态投影为可显示的数据，View 负责 Cocos 输入和显示。AST 检查确认三个 ViewModel 均无 `cc` 或 `@forge/runtime` 的直接导入，本次运行四个纯 Node 业务测试全部通过，覆盖了商店和完整的果园结算示例。简单确认框用参数和返回值即可，只有带业务状态的交互才需要自己的 Store。[业务测试](tests/starter-slices.test.ts#L30) · [果园领域会话](assets/code/battle/domain/OrchardSimSession.ts#L30)
- **显式资源租约、Scope 和单一 Luban 数据源。** 一次打开持有资源、退出释放，配置从 Excel 经生成类型进入 ViewModel，这些约定能说明对象由谁负责。`Scope` 的公共职责可以收窄到拥有、取消和释放。归还池节点、释放纹理、停动画的细节放回资源池、缓存和动画执行者，由它们向 Scope 注册清理。[现有 Scope 契约](assets/forge/core/contracts-lifecycle.ts#L64) · [资源租约](assets/forge/core/contracts-assets-ui.ts#L34) · [Luban 配置](forge.config.json#L14)

## 窗口由一个状态模型决策，Cocos 负责执行

`WindowStackState` 同时保存活动栈、分包加载、弹窗队列和复用池。`ActiveViewRecord` 声明了 `preparing`，但实际记录在资源准备完毕后才创建，初态就是 `entering`。于是打开、返回、队列取消和归池各自看到的是不同阶段的窗口。把这些文件合并成一个大类，仍然回答不了“现在谁拥有这个请求”。[窗口状态](assets/forge/runtime/window-stack-state.ts#L12) · [状态声明](assets/forge/runtime/ui-manager-types.ts#L25) · [记录创建](assets/forge/runtime/window-opening.ts#L219)

我会保留 `UIManager.open(key, params)` 和四层导航，在内部给每次请求一个身份，从收到请求起一直跟到取消或关闭。准备中的导航可以取消，已显示的页面可以挂起与恢复，每次打开只产生一个最终结果。栈的顺序、可接收输入的窗口和返回键目标都由同一个模型决定。Cocos 执行节点挂载、相机层、遮罩和动画。业务监听止于开始关闭，视觉租约止于退场完成，池中节点由池独占。异步加载和动画回调携带请求身份，旧回调可以安全结束。

对 `NodeHostAdapter`，我的选择是撤掉生产代码对整套模拟节点接口的依赖。它有 35 个成员，横跨节点树、点击、拖拽、文字、精灵和帧调度。内存宿主沿父链判断能否点击，Cocos 宿主则操作 `BlockInputEvents`。前者适合控制测试顺序，遮罩是否真的拦住后面的按钮必须由引擎验证。让导航、队列和列表几何在 Node 中直接测试，让少量 Creator Web 场景验证输入命中、滚动和渲染层。二者分别回答不同的问题。[宿主接口与模拟点击](assets/forge/runtime/node-host.ts#L13) · [Cocos 输入实现](assets/forge/runtime/cocos-bridge.ts#L279)

## 普通设置和经济账本分别承诺什么

音量设置允许帧末合并，关卡奖励要求余额与收据一起提交，同一局重复结算只能发一次。我会保留这两种显式写入方式，共用存储后端与编码实现。当前 `AccountStore` 自行创建事务存储，`TransactionalPersistStore` 同时充当普通存储接口与底层后端。它还会记录事务期间普通 Signal 的写入，失败时反向写回。一个观察余额的界面因此介入了交易异常的传播路径。[账户构造](assets/code/lobby/account/AccountStore.ts#L45) · [事务实现](assets/forge/core/storage.ts#L49) · [Signal 写入](assets/forge/core/signals.ts#L138) · [回滚实现](assets/forge/core/signal-rollback.ts#L8)

目标设计是让装配层为一个存储后端的每个命名空间创建一个写入协调器，业务拿到指定账本。一次命令先在事务私有数据上计算余额、收据和相关标志，再持久提交，最后向 Signal 发布已提交快照。Store 定义发奖规则，账本负责原子性、重试和恢复，视图订阅只消费结果。用同一套规则判断“能否领取”和“是否已经领取”，页面可直接复用它。

## 应用装配和渠道能力的公共入口

现在大厅与战斗安装器都接收含九个成员的 `FeatureBundleInstallContext`，其中包括根 Scope、裸存储后端、普通存储和完整 UI 接口。战斗安装器实际只取其中五项。我会继续让 `GameRoot` 显式装配，引入模块自己的子 Scope，按模块构造它实际需要的依赖。模块安装成功后才对外提供注册项，安装中途失败可以整体释放并重试。这样业务作者沿构造函数就能看见依赖，后续新增能力也有明确的安装位置。[安装契约](assets/code/shared/contracts/app-contract.ts#L16) · [战斗安装器](assets/code/battle/BattleModuleEntry.ts#L23) · [启动层传参](assets/boot/GameRoot.ts#L144)

支付尤其需要在接口上作取舍。`GameSdk.payments.request` 可以调用渠道收银台，`IapRecoveryMachine.purchase` 则拥有验单、发货和确认协议。它们作为并列公开入口时，业务作者得自己判断用哪条路径才会补单。我会让产品侧只有一个购买入口，渠道实现负责拉起支付、查询未完成交易和渠道确认。订单状态机统一负责验单、幂等发货和恢复。激励广告也应由一个控制器决定互斥与超时。录屏、分享、热更新按项目启用，游戏名等产品配置由项目提供。这里调整的是逻辑入口，包体收益要从发布产物测量。[渠道支付入口](assets/forge/runtime/channel-sdk-session.ts#L92) · [支付驱动与验单契约](assets/forge/runtime/iap-recovery.ts#L24) · [渠道产品默认值](assets/forge/runtime/minigame-adapter.ts#L67)

## 让类型和生成工具兑现它们的承诺

资源键的方向正确，现有泛型却混用了资源类别和加载结果。我用仓库的 `tsconfig.json` 查询类型，`assets.getSync(BattleAssets.cropsTable)` 被推断为字符串字面量 `"JsonAsset" | undefined`，Cocos 加载器实际交付 `cc.JsonAsset` 实例。这会让一个看似强类型的扩展接口把错误留给接入方。建议共享键只声明类别，由宿主把类别映射到真实对象，Luban 加载入口直接交付 `TbCrops` 等表实例。这样业务拿到的值、编辑器提示和契约一致。[资源键定义](assets/forge/core/contracts-assets-ui.ts#L24) · [作物表键](assets/code/shared/contracts/battle-contract.ts#L24) · [实际加载](assets/forge/runtime/cocos-assets.ts#L77)

页面制作也应有一个默认流程。Prefab 负责节点结构，一份视图声明负责要绑定的字段和遮罩、内容、动画槽位，生成器和 `forge check` 共同消费同一份解析结果。沿用生成的 `*Binding` 和显式角色检查。建议将角色与字段一起写进 `view-bindings.json`，由工具生成现有门禁使用的 `view-roles.json`，作者只维护一处。按 Prefab 推导绑定和蓝图编辑可作为这套流程的导入工具。面向业务公开一种视图基类即可。[当前绑定与角色配置](forge.config.json#L25) · [绑定生成](tools/forge/view-bindings.mjs#L13) · [另一套视图基类](assets/forge/runtime/bound-view.ts#L18)

## 我会用这三个场景验收重构

1. **从活动页也能进果园。** 两个入口共用同一结算契约。业务确认完成的一局，即使入口页面已关闭，仍有且只有一笔收据。导航取消且玩法未完成时没有奖励。
2. **冷加载时按返回，再重新进入。** Node 测试可逐步验证请求、栈和租约的归属。真实 Web 场景可验证旧页面收不到模态层下的点击，旧加载晚到也不会把已取消的页面挂回去。
3. **再接一个支付渠道。** 新增工作集中在渠道驱动、装配和该渠道的协议测试。商店页面、账户发奖规则和补单状态机沿用同一份实现。

第一步我会重划对局结算与账本的边界，第二步建立窗口请求的统一状态模型，再收窄渠道入口和统一视图制作流程。这样的次序优先解决后续每个玩法、页面和渠道都会继承的设计问题。

## 对 Gemini 七项重构建议的取舍

Gemini 4 Neon 提出的 `core / cocos / kits / tools` 可以作为逻辑职责图。`tools` 在构建期运行，`kits` 是选装入口，Cocos 宿主可以落在现有 `assets/forge/runtime/`。继续沿用项目已有的四个物理根目录与粗粒度分包。包体优化以 Creator 实际产物为准。下面沿用 Gemini 的提案顺序。[Gemini 重构蓝图](REVIEW_GEMINI_4_NEON.md#L299)

单独评价重构方案，我给 **8/10**。Cocos 宿主、渠道能力和工具链的职责判断切中模板的实际需要。主要扣分在部分建议超出了源码证据，以及把测试基线排在七项之末。

### 1. 内核、存储与契约 — 部分采纳

采纳事务私有暂存、持久提交后发布 Signal、资源类别映射到真实宿主类型。`Scope` 保留统一的取消和释放协议，租约可由 `own()` 托管，显式提前释放仍要解除旧清理回调。红点直接从源 Signal 派生值，也比通过 `effect` 将同一状态复制到另一个 Signal 更容易保持一致。

存储可以共享一个写入协调器，业务侧分别使用普通偏好和原子账本接口。`flushMode` 能表达写入时机，表达不了余额与收据必须共同提交的承诺。归档设上限前要能从权威记录判定旧订单是否已经发货，否则渠道重送旧订单就可能重复发奖。另外，对 `core` 和公共契约共 21 个文件检查了静态导入，值依赖无环，计入类型导入后有一组五文件循环。整理契约依赖有利于维护，其收益应按类型边界评估。[收据查询](assets/forge/core/storage-receipts.ts#L166) · [红点绑定](assets/forge/core/red-dot.ts#L183) · [静态值依赖检查](tools/forge/module-cycles.mjs#L4)

**Luban 单例表已有运行能力。** 在临时副本把 `TbCrops` 改成 `mode=one`、清空索引。仓库自带的 Luban 5.1.0 严格导出单行数组，当前 `parseLubanTable` 和 `acquireLubanTable` 都成功读到 `plum`。应补一条跨导表与加载的测试。项目里按主键编辑 Excel 的 CLI 是另一项功能。[生成模板](tools/luban/bin/Templates/typescript-json/schema.sbn#L248) · [纯数据加载](assets/forge/core/luban.ts#L25) · [按需加载](assets/forge/runtime/luban-loader.ts#L8)

### 2. 收窄 Cocos 宿主 — 采纳主方向

生产 UI 直接使用 Cocos 的命中、相机、节点与布局语义，Node 中保留可控的导航状态和几何测试。当前已有的微信和抖音 `assets/main/index.js` 里都能找到 `MockRuntimeNode` 的相关代码和支付状态机。应将测试宿主移到测试入口，让渠道按需装配，再构建同配置产物比较主包字节。仅调整目录或别名无法证明包体收益。

模态遮罩继承实际 UI 根节点的层，重算后让最上方弹窗可以交互。`Sorting2D` 可作为明确启用的能力。对于 `TransformOwnership`，先将框架动画写入专属节点或属性，再用会话令牌废弃旧回调。令牌能识别框架自己的过期操作，对业务脚本直接写同一属性则需另定所有权约束。[节点宿主](assets/forge/runtime/node-host.ts#L13) · [Cocos 遮罩实现](assets/forge/runtime/cocos-bridge.ts#L279) · [属性写入监测](assets/forge/runtime/transform-ownership.ts#L21)

### 3. 窗口管理和帧调度 — 采纳状态模型，调整调度范围

采纳请求身份、场景切换次序、模态输入重算和可取消过渡。一个窗口请求从准备到结束有一个状态写入者。弹窗队列只负责优先级与顺序，Cocos 负责执行画面变化。是否拆成两个类按这些职责决定。同一 `ViewKey` 的重复打开可表示重复点击，也可表示两次独立选择，合并策略应由视图语义决定。

统一 Cocos 帧内的更新、布局、绘制后清理入口。广告前台超时继续由 `ClockDriver` 计时，对局离散事件继续由逻辑时钟推进，否则跳帧、进后台和暂停玩法都会改变原本独立的行为。验收时分别推进一帧、前台一秒和一局逻辑时间。[窗口记录](assets/forge/runtime/ui-manager-types.ts#L25) · [绘制后调度](assets/forge/runtime/cocos-bridge.ts#L212) · [前台超时](assets/forge/core/clock.ts#L101)

### 4. 模拟算法 — 先换路点搜索，按负载选数据结构

采纳 `FixedStepClock` 和 `DiscreteEventClock` 两个名称，分别对应固定步长与按时间派发事件。路点图的边权是非负距离，适合采用 Dijkstra，并明确等长路径的稳定选择规则。离散事件队列也有优化依据。用 100 个暂停事件和 100 个可执行事件推进一次，实测触发了 100 次数组排序。建议把暂停组移出活动队列，选用索引堆时验证相同时刻的优先级、插入顺序、取消以及暂停恢复。[路点搜索](assets/forge/kits/simulation/waypoint-graph.ts#L40) · [暂停组排序](assets/forge/kits/simulation/clock.ts#L28)

四邻接、等代价网格的 BFS 已能给出最短路。一次合法的 `10000 × 10000` 网格相邻格查询，只调用了 4 次 `walkable`。为整图预分配一个 `Int32Array` 父节点表，就要 400,000,000 字节。后者是按元素大小推算的内存量。大而稀疏的图应按访问量分配，稠密地图的长距离查询再比较 A\*。果园实际的工作队列容量为 1，环形队列留给真正需要长队列的玩法。[网格搜索](assets/forge/kits/simulation/grid-route.ts#L4) · [果园队列容量](assets/code/battle/domain/OrchardSimSession.ts#L82)

### 5. 商业化、渠道、音频与网络 — 采纳能力拆分和单一购买入口

将验单、幂等发货、待渠道确认和逐笔重试交给同一订单状态机，微信、抖音或原生 SDK 各自实现驱动。激励广告由一个控制器协调全屏互斥、音频暂停与超时。删除含义重复的调用别名，将产品名和咪咕专用接入移出通用模板。后续项目可以明确选用相应渠道能力。

HTTP 的取消与错误传播、音频播放额度、遥测重试各有独立职责。HTTP 协议逻辑保持可脱离 Cocos 测试，端侧请求由传输适配器承担。原生热更新作为选装项，文件接口采用字节，激活前校验清单和内容，清理旧版本时保留可回滚版本。发布验收比较启用与停用渠道能力的两次同配置构建。[双层支付入口](assets/forge/runtime/channel-sdk-session.ts#L92) · [订单状态机](assets/forge/runtime/iap-recovery.ts#L51) · [热更新文件契约](assets/forge/runtime/pal-native.ts#L40)

### 6. 绑定和工具链 — 采纳共享模型，保留仍在用的能力

业务采用一种生成 Binding 的方式。生成器和审计共享同一份 Prefab 结构，按实例解析嵌套覆盖及 Variant。TypeScript 文件读取、语法树和模块解析也可以在一次命令中复用，需要类型语义的规则再使用 `TypeChecker`。我统计了本次 `forge check` 中通过 `fs.promises.readFile` 对 `assets/**/*.ts` 的读取，110 个不同文件合计读取 351 次。这给出了直接的优化目标，实际用时应单独测量。[门禁入口](tools/forge/cli.mjs#L326) · [绑定审计](tools/forge/game-bindings.mjs#L89)

先把 AssetDB 文件身份、Luban 旧产物清单和带哈希名称的发布清单纳入验收。`project-artifacts.mjs` 仍由 `check` 调用，蓝图编译器仍被 `creator-roundtrip` 用来产生嵌套与变体样例。统一作者入口后，可以将这些验证能力移进对应工具或测试夹具，再删除重复实现。原生压缩包按需读取条目及必要头部，CLI 参数解析器的替换排在数据正确性之后。[产物检查入口](tools/forge/cli.mjs#L337) · [Creator 往返验证](tools/forge/creator-roundtrip.mjs#L112) · [原生归档读取](tools/forge/native-package-audit.mjs#L53)

### 7. 自动化基线 — 采纳，并提前到重构之前

采用独立测试类型配置，纳入 Node 和工具依赖的类型声明。我在内存中将四个测试文件加入当前 TypeScript 配置，得到 29 条诊断，其中有环境和声明问题，也有确定的契约错误。测试里的 `scheduleEndOfFrame` 返回 `Array.push()` 的数字，接口要求返回 `void` 或取消函数。优先锁定窗口、交易和导表的行为，分别用 Node 状态测试、Creator 实际输入、隔离产物测试验收。[现有类型检查范围](tsconfig.json#L25) · [测试回调](tests/forge-core.test.ts#L64)

### 两个可以先做的性能优化

- **虚拟列表的重复布局。** 内存宿主中将滚动偏移从 1 改为 2 像素，可见索引均为 0 到 10，业务重新绑定 0 次，却执行了 11 次格子尺寸设置和 11 次位置设置。可以跳过可见范围内的重复布局，数据、视口、格子尺寸变化时仍要刷新。[格子布局](assets/forge/runtime/virtual-list.ts#L197) · [可见窗口重算](assets/forge/runtime/virtual-list.ts#L269)
- **引导遮罩的静止重绘。** 值得缓存焦点几何、视口、样式和动画进度。当前绘制路径会清空并重画遮罩、阴影和轮廓，移动中的目标和相机要继续跟随。源码可以确认绘图调用，GPU 节省和实际帧时间需要用设备测量。[三组绘图操作](assets/forge/runtime/GuideCutoutOverlay.ts#L345)

我的落地顺序是先补针对性的测试，再收拢窗口与交易状态、保护 AssetDB 写入。随后收窄 Cocos 宿主和渠道入口、合并工具解析，最后按地图与事件的实际规模选择专用数据结构。
