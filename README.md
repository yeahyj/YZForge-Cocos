# YZForge-Cocos (Forge Next + Luban Starter Template)

Forge **3.2** 基于 **Cocos Creator 3.8.8** 和 **Luban 5.1.0**。框架能力位于 `assets/forge/`，果园、商店、钱包及弹窗是可替换的接入示例。

## 按当前任务上手

| 目标               | 先掌握什么                                                                                                 | 可直接运行的命令                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 做第一个页面       | 用 `Scope` 管生命周期，`Signal Store` 存状态，ViewModel 提供显示值，生成绑定连接预制体，`ViewKey` 打开窗口 | `npm run forge -- context`                             |
| 做一局可撤销的玩法 | 从 `CommandStore` 和一条纯规则开始。需要寻路、流程或回放时按需导入套件                                     | `npm run forge -- new gameplay lobby.puzzle --dry-run` |
| 查问题和验收       | 从 F8 导出的诊断包检查窗口、输入和资源。用固定种子复现测试，最后测量设备预算                               | `npm run test:fuzz -- --seed 42 --dry-run`             |

## 开发常用入口

**调试面板**　从 Creator 打开浏览器预览，按 **F8** 或点击右上角的 **Forge · F8**。需要让 AI 读取同一会话时，运行 `npm run devtools`，在新窗口操作，然后在另一个终端执行 `npm run --silent forge -- inspect`。

在当前工程运行 `npm run --silent forge -- context` 可查看实际分包、首屏、注册入口与回放文件。`capabilities` 列出当前工程提供的能力，`fix` 预览可安全修复的项目设置，确认范围后加 `--write`。

- [生成玩法、配表与确认框](docs/quick-authoring.md) 说明如何创建有生命周期和测试的玩法模块、自动注册 Luban 工作簿、直接请求用户确认。
- [玩法流程与回放](docs/gameplay-flow.md) 提供可取消流程、层级状态机、撤销和确定性回放。[棋盘与范围查询](docs/quick-authoring.md#棋盘与范围查询) 介绍方格、六边形和动态空间索引。
- [运行时诊断](docs/devtools.md) 和 [长时间运行验收](docs/stress.md) 说明如何检查资源持有、信号依赖、任务和压力测试指标。

## 创建新游戏

在本仓库完成 `npm ci` 后选择一个起点。默认创建空白工程，每个新工程都有独立的项目 UUID 和存档命名空间。

```bash
npm run forge -- create ../MyGame
npm run forge -- create ../Lights --template puzzle
npm run forge -- create ../TideMail --template courier
npm run forge -- create ../Orchard --template orchard
```

- [工程创建和升级](docs/projects.md) 介绍模板边界、框架测试和升级冲突处理。想看多关卡、撤销、资源限制与通关测试如何协作，可以从 [《潮汐邮航》的规则](templates/courier/assets/code/lobby/start/CourierStore.ts) 开始。
- [AI 开发工具](docs/ai-tools.md) 可查符号、上下文、调用示例、修改计划和验证范围。
- [会话与导航](docs/sessions.md)、[输入和时钟](docs/input-time.md)、[语言与主题](docs/localization.md) 介绍按需使用的运行时能力。
- [存档故障与迁移](docs/resilience.md) 和 [性能验收](docs/performance.md) 给出故障测试、资源预算和测量方法。
- [从新项目开始](docs/development.md) 包括 20 个常用入口、AI 定位代码、切片生成、实时面板与点击回放。
- [视图绑定与动效](docs/view-bindings.md) 和 [玩法套件](docs/optional-kits.md) 介绍按需使用的能力。
- [存档 v2](docs/save-v2.md) 和 [渠道接入与测试](docs/channel-testing.md) 说明故障处理和验证边界。
- [示例项目指南](docs/sample-game.md) 说明如何只改表新增关卡、配置商品与核对结算。

示例从 `yzforge:v2:` 开始新档，旧档不迁移。已有项目接入前应先确定自己的存档命名空间。

## 找到要改的代码

从项目根目录运行。下列只读命令返回 JSON，脚本可检查 `ok`、`summary` 和 `diagnostics`。用 `npm run --silent` 可去掉 npm 的命令回显。

```bash
npm run --silent forge -- --help
npm run --silent forge -- doctor
npm run --silent forge -- new popup lobby.settings --dry-run
npm run --silent forge -- impact AccountStore
npm run --silent forge -- test lobby.shop --dry-run
npm run --silent forge -- explain
npm run --silent forge -- explain lobby.shop-popup --context
npm run --silent forge -- table
npm run --silent forge -- table --name TbShopItems --key 1002
```

`explain` 从视图声明和实际注册关系提取入口、组件、绑定、预制体、配置表和测试。省略视图 ID 时列出所有视图。`table` 从注册工作簿读取表名、输入文件、索引和模式。[逐文件审查与性能对照](docs/framework-review.md) 记录了核心算法、生命周期、存档及工具的验证范围。

## 从一个商店按钮读懂框架

| 想改的行为                   | 从哪里开始                                                                                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 显示商品、更新按钮、响应点击 | [商店弹窗](assets/code/lobby/shop/LobbyShopPopup.ts) 的 `onBind` 依据商品样式借出卡片。[ShopGoodsCard](assets/code/lobby/shop/ShopGoodsCard.ts) 负责把展示数据写入组件。                                                                                                    |
| 何时可买、显示哪个奖励       | [商店 ViewModel](assets/code/lobby/shop/LobbyShopViewModel.ts) 的 `itemView(id)` 返回该商品的只读信号，`buy(id, orderId?)` 提交操作并生成提示。                                                                                                                             |
| 资格、扣款、发奖及重试       | [AccountStore](assets/code/lobby/account/AccountStore.ts) 的 `purchase(goods, orderSeq?)` 检查规则。[WalletLedger](assets/code/shared/wallet/WalletLedger.ts) 持有大厅和战斗共用的账本。需要跨视图重试时，首次提交前用 `reserveActionId()` 取得并保存编号，重试沿用该编号。 |
| 预制体节点和配表             | [生成绑定](assets/code/lobby/shop/LobbyShopPopupBinding.ts) 标出模板和货架路径。编辑完成后运行 `npm run generate`。                                                                                                                                                         |

下面是商品循环里的核心逻辑。完整的异常提示和图标租约处理见 [LobbyShopPopup.ts](assets/code/lobby/shop/LobbyShopPopup.ts)。

```ts
const itemSig = vm.itemView(item.id);
effect(() => {
    card.applyPresentation(itemSig());
}, session.scope);

this.bindClick(card.btnAction, () => {
    toasts.show(vm.buy(item.id).toast);
});
```

关闭时，交互订阅和按钮监听随 `session.scope` 结束。卡片节点与图标由 `session.visualScope` 持有到退场完成。下次打开同一弹窗时，节点可以复用，监听重新绑定。

## 目录拓扑

```text
assets/
├── boot/                         # 启动壳 (Bootstrap.scene + GameRoot.ts, 首屏零业务战斗代码加载)
├── forge/                        # 框架底座 (@forge/core 零引擎内核 + @forge/runtime 宿主桥与 Luban 加载器 + 可选的 @forge/kits/*)
├── code/
│   ├── shared/contracts/         # 跨包轻量契约 + Luban 生成的零引擎强类型表定义 (cfg/schema.ts)
│   ├── shared/wallet/            # 主包游戏钱包，大厅兑换与战斗结算共用一本账
│   ├── lobby/                    # [code-lobby 分包] 主城示范切片 (AccountStore + LobbyHomePage + LobbyShopPopup)
│   └── battle/                   # [code-battle 分包] 玩法示范切片 (OrchardSimSession + BattleStagePage)
└── res/
    ├── lobby/                    # [res-lobby 分包] 主城与商店 Prefab + Luban 导出的主城 JSON 配置 (shop-items.json、stages.json)
    └── battle/                   # [res-battle 分包] 玩法关卡 Prefab + Luban 导出的战斗 JSON 配置 (crops.json)
config-tables/                    # 策划编辑的游戏配置表（shop_items.xlsx、crops.xlsx）
project-settings/                 # Luban 导表配置、构建设置与发布配置
└── luban/                        # 导表配置 (luban.conf)、表注册清单 (__tables__.xlsx)、类型与枚举定义
tools/
├── forge/                        # Forge CLI (Luban 导表桥接 / 强类型绑定生成 / 架构静态门禁 / 分包预算审计 / MCP)
└── luban/                        # Luban 5.1.0 执行程序 (bin/) 与按需便携 .NET 8 运行时 (.dotnet/, 已在 git 中忽略)
tests/                            # 纯 Node 秒级单元测试 (框架原语 + Luban 配置加载 + 示范业务切片全链路)
```

## 快速上手命令

```bash
# 0. 使用 Node ^22.13.0 或 >=24，先在 Creator 3.8.8 打开工程一次，生成 temp 中的声明
npm ci

# 准备便携 .NET 8 与 Luban 5.1.0
npm run luban:setup

# 1. 运行 Luban 导表 (config-tables/*.xlsx -> cfg/schema.ts + 分包 config/*.json) 并生成 Prefab 强类型绑定 (*Binding.ts)
npm run generate

# 2. 运行 Forge 架构、跨包隔离、Luban --strict 外键/类型校验与预制体绑定门禁
npm run check

# 3. 运行纯 Node 单元测试 (无需启动 Cocos 编辑器即可测试 Store / ViewModel / Luban / Simulation)
npm test
npm run test:framework

# 4. 完整门禁验收 (ESLint + Prettier + Forge Check + TypeScript + Node Tests)
npm run verify

# 5. 打开 Creator 的 Bootstrap 场景并启用浏览器预览，验证帧调度、遮罩命中、冷加载返回与果园结算
npm run test:preview
npm run test:devtools
npm run test:input

# 6. 运行会校验输出的性能基准，查看各场景耗时中位数和存档读写量
npm run bench
npm run bench -- --sample orchard
```

## 验收发布包

微信、抖音的发布配置分别位于 `project-settings/release/wechat-release.json` 和 `project-settings/release/douyin-release.json`。两份发布配置均显式使用横屏，与 1920×1080 的设计分辨率一致。两个配置启用 Creator 3.8.8 的模块裁剪（`experimentalEraseModules`），按启动层实际导入的入口保留渠道能力。Creator 命令行可直接使用配置，例如在项目根目录运行 `CocosCreator --project . --build "configPath=project-settings/release/wechat-release.json"`。在编辑器手动创建构建任务时可开启相同选项。

Creator 构建微信、抖音小游戏时会自动检查 `game.json`、分包里的业务脚本与资源清单、预载列表和实际字节数。检查会核对源配置和预制体的资源身份，解析独立文件、合包及版本后缀，并检查导入文件和图片、音频原始文件。缺失、空文件或预算超限会使本次构建失败。Creator 进程需能找到项目要求版本的 Node，可用 `FORGE_NODE` 指定其可执行文件。

CI 可以把完整门禁和最终产物检查放进同一条命令。将示例路径替换为实际构建产物。

```bash
npm run verify:release -- --channel wechat --buildDir build/wechatgame
npm run verify:release -- --channel douyin --buildDir build/bytedance-mini-game
npm run verify:release -- --channel android-apk --buildDir path/to/game.apk
npm run verify:release -- --channel ios-app --buildDir path/to/game.ipa
```

Android 同时支持 AAB，iOS 同时支持已生成的 `.app` 目录。原生检查读取包内启动配置、应用文件和资源分包。只需复查产物时可直接运行 `npm run forge -- release-check` 并传入相同参数。

## 按主键修改已有配置

日常调数值直接编辑 `config-tables/` 下的 Excel。模板中每个文件放一张业务表，页签用「商店商品」「果园作物」这样的名称。代码与命令使用注册清单的 `full_name`，例如 `TbShopItems`。已登记的单工作表、单主键 map 表支持按主键查询和预览字段修改。

```bash
npm run forge -- table --name TbShopItems --key 1002
npm run forge -- table --name TbShopItems --key 1002 --set sort --value 25
```

第二条命令返回前后值，并在源表副本上执行完整 Luban `--strict`。以连字符开头的值使用等号传入，例如 `--value=-5`。加上 `--write` 才会在校验成功后替换源工作簿，随后运行 `npm run generate` 更新生成物。数据类型错误会指向源工作簿和出错单元格。含公式的工作簿可按主键查询，修改时用 Excel 重算并保存公式结果。

## 标准业务切片开发流程 (`Luban + Store → ViewModel → *Binding View`)

1. **编辑配置表**。在 `config-tables/` 中新增或编辑业务 Excel。新增表时，在 `project-settings/luban/__tables__.xlsx` 登记，`input` 填相对 `config-tables/` 的路径，如 `shop_items.xlsx`。需要打入特定资源包的表，通过 `forge.config.json` 的 `luban.dataRoutes` 指定输出目录。运行 `npm run generate` 导出。
2. **编写 Store 与 ViewModel**：
   - 在 `Store` 中使用 `signal` / `computed` 与 `PersistStore`（普通状态）或 `TransactionalPersistStore`（账本幂等状态）。
   - 在 `*ViewModel.ts` 中直接注入 `Store` 与 Luban `TbXxx` 表实例（**禁止包无状态 `*Service` 壳，禁止导入 `'cc'` 或 `@forge/runtime`**）。
3. **制作 Prefab 并生成 `*Binding.ts`**：
   - 在 Creator 中将视图组件挂在 Prefab 根节点。根节点承载遮罩，启用默认弹窗动画时，将 `forgePanel` 指向内部面板。手动指定 `forgeContent` 时选择视图内的子节点。
   - 首次制作时，视图脚本可先继承 `ForgeView`。将它挂到 Prefab 根节点并保存后，运行 `npm run forge -- bind`，然后改为继承同目录生成的 `<视图类名>Binding`。日常改动只需保存 Prefab 并重新生成。
   - 用前缀标记代码要访问的节点。`btn_buy_pack` 生成 `btnBuyPack: Button`，`lbl_buy_pack` 生成 `lblBuyPack: Label`，静态文字命名为 `Caption`。每个视图内的字段名唯一，生成器按实际组件检查类型。节点移动后会更新生成路径。内嵌视图管理自己的子节点。
   - 支持 `btn_`、`lbl_`、`spr_`、`scroll_`、`edit_`、`toggle_`、`slider_`、`rich_`、`progress_`、`spine_`、`dragon_`。`node_` 和 `tmpl_` 指向节点本身，`comp_` 使用该节点上唯一的项目组件并推导导入。
   - `npm run forge -- bind --check` 校验生成物、实际组件与槽位。共用同一视图脚本的 Prefab、Variant 和场景实例需满足同一组字段路径和类型。`npm run check` 还会检查视图继承和手写节点查找。
4. **绑定视图与分包懒加载装配**：
   - 在组件下用 `definePage` 或 `definePopup` 声明键、Prefab、组件、缓存策略和配表。例如商店声明 `tables: {shopTable: [LobbyAssets.shopItemsTable, TbShopItems]}`。每次打开都执行 `prepare`，TypeScript 从组件挂载参数推导其必需的返回字段。`onBind(session, data)` 同步绑定。把 `registerViews(ctx, [HomePage, ShopPopup])` 直接写成分包入口类 `install` 方法内的一条语句。
   - `npm run forge -- explain lobby.shop-popup` 列出页面的注册入口、Prefab、配表、绑定和测试。添加页面声明后，打开 Creator 并执行 `npm run forge -- ui-scaffold <viewId>` 可创建根 Prefab 和相邻绑定。重复执行会保留已有 Prefab 的 UUID 与人工布局。`npm run forge -- check --fix` 可补齐缺失的 import-map 映射，并更新绑定。
   - 视图用 `this.bindClick(button, handler)` 绑定按钮，当前会话负责输入锁与监听回收。跨视图重试购买或结算时复用发起动作时分配的订单号或局号。
   - `ForgeView.onViewTick` 在引擎更新后、布局前运行。需要自行订阅时，从 `@forge/runtime/cocos-bridge` 使用 `onCocosFrame(phase, callback, scope)` 或单次的 `onceCocosFrame(phase, callback)`。阶段依次是 `beforeUpdate`、`update`、`layout` 和 `afterDraw`，两个函数都返回取消订阅的回调。

### 接入约束

- 每个 `PersistKey` 的 ID 与版本唯一确定一种数据结构。不要复用账本 ID 或 `receipt/` 前缀。账本 JSON 快照只读，`applyState` 必须返回新的状态对象。事务成功后才通知观察者。
- 写前日志使用 v2。损坏或不兼容的待重放日志会保留现场并阻止打开，当前版本不执行旧日志迁移。缺少持久化能力时启动失败。支付恢复只读取带账本与收款人归属的票据。
- `GameSdk` 使用命名参数。虚拟列表在视口变化时复用已测量的行高。若行高函数依赖外部宽度，宽度改变后重新调用 `setItems`。

### 结算与渠道接入

`GameRoot.initialStage` 默认为 0，启动大厅。设置为正数后直接进入对应关卡，启动层分配局号并持有 `WalletLedger`。大厅与战斗共用 `account.wallet`。通过 `wallet.settleBattle(reward)` 按局号结算，只有 `credited` 显示新增金币。收据损坏待核对时会保存局号、果实数和原始奖励，玩家可以返回大厅。重启后用 `wallet.listPendingBattles()` 查原局，有独立到账明细后调用 `wallet.reconcileBattleReward({ledgerId, orderId, delivery})`。收据、余额与待核对记录在同一事务内更新。

首购奖励倍率由商品规则决定。某一商品资格主备槽同时损坏时，只暂停该商品的新兑换。重试一笔带首购规则凭据的已到账订单可修复该商品资格。每日补给核对完成后，同一会话内的按钮与红点随该订单更新。

Web 使用同源共享存储时，先 `await acquireWebStorageWriter(localStorage, 'yzforge:v2:', scope)`，再用返回的后端打开普通存档与事务账本。同一后端和前缀下，普通偏好的帧末写入与账本事务共用日志顺序，已提交但尚待重放的值可以直接读取。持锁会话退出并刷盘后，其他标签页重新进入即可接管。缺少 Web Locks 或已有持有者时，启动会显示原因。

收据损坏且无法恢复时会抛出 `FORGE_RECEIPT_UNCERTAIN`。支付恢复将这笔订单保留为 `pending-recovery`。核对独立的到账明细后，调用 `ledger.reconcileOrder(input, {ledgerId, orderId, delivery})`。`already-granted` 补记幂等凭据，`not-granted` 将具备发放资格的奖励与凭据一次提交。缺少到账明细时继续保留票据。

新建渠道会话可用 `new GameSdk({config, runtime, owner, adapter, clock})`，另可传入 `audio`、`integrations` 和 `privacy`。

账号在 `code-lobby` 中独立初始化，大厅视图按需注册。启动层通过 `BattleWallet` 给战斗模块提供同一账号的金币余额和结算入口，即使大厅注册失败，玩法仍可按局号提交奖励。共享存储后端与命名空间的模块通过 `TransactionalPersistStore.open(backend, prefix)` 取得同一事务协调器。自定义适配器若包装同一存储，应提供同一个 `storageIdentity` 对象。账本在持久提交后发布钱包状态，完成的订单按单号归档，供跨会话幂等查询。

通过 `@forge/runtime/channels` 的 `GameSdk.createPurchases` 传入接收权益的账本 `store`、服务端钱包身份 `recipientId` 和渠道的支付、查询、确认方法。验单的最终结果应携带服务端核实的 `recipientId`。收银台返回 `busy` 时可用原单号重试，已调起渠道但结果未知时返回 `pending-recovery`。激励广告使用 `ads.showRewarded`。独立接入可以从 `@forge/runtime/commerce` 使用对应的控制器。原生热更新入口是 `@forge/runtime/native`。下载中断后重试会用签名清单的大小和摘要复核暂存文件，仅补下缺失或损坏的文件。
