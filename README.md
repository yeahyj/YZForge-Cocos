# YZForge-Cocos (Forge Next + Luban Starter Template)

基于 **Cocos Creator 3.8.8**、**Forge Next** 与 **Luban 5.1.0** 提纯的零包袱标准新项目脚手架。

## 目录拓扑

```text
assets/
├── boot/                         # 启动壳 (Bootstrap.scene + GameRoot.ts, 首屏零业务战斗代码加载)
├── forge/                        # 框架底座 (@forge/core 零引擎内核 + @forge/runtime 宿主桥与 Luban 加载器 + @forge/kits/simulation)
├── code/
│   ├── shared/contracts/         # 跨包轻量契约 + Luban 生成的零引擎强类型表定义 (cfg/schema.ts)
│   ├── lobby/                    # [code-lobby 分包] 主城示范切片 (AccountStore + LobbyHomePage + LobbyShopPopup)
│   └── battle/                   # [code-battle 分包] 玩法示范切片 (OrchardSimSession + BattleStagePage)
└── res/
    ├── lobby/                    # [res-lobby 分包] 主城与商店 Prefab + Luban 导出的主城 JSON 配置 (shop-items.json)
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
# 0. 若新机器未装 .NET 8 Runtime，一键自动准备便携 .NET 8 + Luban 5.1.0
npm run luban:setup

# 1. 运行 Luban 导表 (config-tables/*.xlsx -> cfg/schema.ts + 分包 config/*.json) 并生成 Prefab 强类型绑定 (*Binding.ts)
npm run generate

# 2. 运行 Forge 架构、跨包隔离、Luban --strict 外键/类型校验与预制体绑定门禁
npm run check

# 3. 运行纯 Node 单元测试 (无需启动 Cocos 编辑器即可测试 Store / ViewModel / Luban / Simulation)
npm test

# 4. 完整门禁验收 (ESLint + Prettier + Forge Check + TypeScript + Node Tests)
npm run verify

# 5. 打开 Creator 的 Bootstrap 场景并启用浏览器预览，验证帧调度、遮罩命中、冷加载返回与果园结算
npm run test:preview
```

## 验收发布包

微信、抖音的发布配置分别位于 `project-settings/release/wechat-release.json` 和 `project-settings/release/douyin-release.json`。两个配置启用 Creator 3.8.8 的模块裁剪（`experimentalEraseModules`），按启动层实际导入的入口保留渠道能力。Creator 命令行可直接使用配置，例如在项目根目录运行 `CocosCreator --project . --build "configPath=project-settings/release/wechat-release.json"`。在编辑器手动创建构建任务时可开启相同选项。

Creator 构建微信、抖音小游戏时会自动检查 `game.json`、分包里的业务脚本与资源清单、预载列表和实际字节数。预算超限会使本次构建失败。Creator 进程需能找到项目要求版本的 Node，可用 `FORGE_NODE` 指定其可执行文件。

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
npm run forge -- table --name TbShopItems --key gem_pouch
npm run forge -- table --name TbShopItems --key gem_pouch --set costGold --value 35
```

第二条命令返回前后值，并在源表副本上执行完整 Luban `--strict`。以连字符开头的值使用等号传入，例如 `--value=-5`。加上 `--write` 才会在校验成功后替换源工作簿，随后运行 `npm run generate` 更新生成物。数据类型错误会指向源工作簿和出错单元格。含公式的工作簿可按主键查询，修改时用 Excel 重算并保存公式结果。

## 标准业务切片开发流程 (`Luban + Store → ViewModel → *Binding View`)

1. **编辑配置表**。在 `config-tables/` 中新增或编辑业务 Excel。新增表时，在 `project-settings/luban/__tables__.xlsx` 登记，`input` 填相对 `config-tables/` 的路径，如 `shop_items.xlsx`。需要打入特定资源包的表，通过 `forge.config.json` 的 `luban.dataRoutes` 指定输出目录。运行 `npm run generate` 导出。
2. **编写 Store 与 ViewModel**：
   - 在 `Store` 中使用 `signal` / `computed` 与 `PersistStore`（普通状态）或 `TransactionalPersistStore`（账本幂等状态）。
   - 在 `*ViewModel.ts` 中直接注入 `Store` 与 Luban `TbXxx` 表实例（**禁止包无状态 `*Service` 壳，禁止导入 `'cc'` 或 `@forge/runtime`**）。
3. **制作 Prefab 并生成 `*Binding.ts`**：
   - 在 Creator 中将视图脚本挂在其 Prefab 根节点，`forgeMaskHost` 指向根节点，`forgeContent` 和 `forgePanel` 指向内容与动画面板。
   - 首次制作时，视图脚本可先继承 `ForgeView`。将它挂到 Prefab 根节点并保存后，运行 `npm run forge -- bind`，然后改为继承同目录生成的 `<视图类名>Binding`。日常改动只需保存 Prefab 并重新生成。
   - 用前缀标记代码要访问的节点。`btn_buy_pack` 生成 `btnBuyPack: Button`，`lbl_buy_pack` 生成 `lblBuyPack: Label`，静态文字命名为 `Caption`。每个视图内的字段名唯一，生成器按实际组件检查类型。节点移动后会更新生成路径。内嵌视图管理自己的子节点。
   - 支持 `btn_`、`lbl_`、`spr_`、`scroll_`、`edit_`、`toggle_`、`slider_`、`rich_`、`progress_`、`spine_`、`dragon_`。`node_` 和 `tmpl_` 指向节点本身，`comp_` 使用该节点上唯一的项目组件并推导导入。
   - `npm run forge -- bind --check` 校验生成物、实际组件与槽位。共用同一视图脚本的 Prefab、Variant 和场景实例需满足同一组字段路径和类型。`npm run check` 还会检查视图继承和手写节点查找。
4. **绑定视图与分包懒加载装配**：
   - 在所属分包的 `*ModuleEntry.ts` 注册视图。将专属配表加入视图的 `preloadAssets`，在 `createView` 中用 `parseLubanTable(TbXxx, assets.getSync(key), key.id)` 构表并注入。这样打开大厅时只加载大厅所需资源。
   - 视图用 `this.bindClick(button, handler)` 绑定按钮，当前会话负责输入锁与监听回收。跨视图重试购买或结算时复用发起动作时分配的订单号或局号。
   - `ForgeView.onViewTick` 在引擎更新后、布局前运行。需要自行订阅时，从 `@forge/runtime/cocos-bridge` 使用 `onCocosFrame(phase, callback, scope)` 或单次的 `onceCocosFrame(phase, callback)`。阶段依次是 `beforeUpdate`、`update`、`layout` 和 `afterDraw`，两个函数都返回取消订阅的回调。

### 结算与渠道接入

账号在 `code-lobby` 中独立初始化，大厅视图按需注册。启动层把同一账号的 `SettleBattle` 注入战斗模块，即使大厅注册失败，玩法仍可按局号提交奖励。共享存储后端与命名空间的模块通过 `TransactionalPersistStore.open(backend, prefix)` 取得同一事务协调器。自定义适配器若包装同一存储，应提供同一个 `storageIdentity` 对象。账本在持久提交后发布钱包状态，完成的订单按单号归档，供跨会话幂等查询。

通过 `@forge/runtime/channels` 的 `GameSdk.createPurchases` 传入接收权益的账本 `store`、服务端钱包身份 `recipientId` 和渠道的支付、查询、确认方法。验单的最终结果应携带服务端核实的 `recipientId`。收银台返回 `busy` 时可用原单号重试，已调起渠道但结果未知时返回 `pending-recovery`。激励广告使用 `ads.showRewarded`。独立接入可以从 `@forge/runtime/commerce` 使用对应的控制器。原生热更新入口是 `@forge/runtime/native`。
