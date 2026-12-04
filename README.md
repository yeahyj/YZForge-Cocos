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
project-settings/                 # 强类型节点绑定清单 (view-bindings.json) 与视图角色约束 (view-roles.json)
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
```

## 验收发布包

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

第二条命令返回前后值，并在源表副本上执行完整 Luban `--strict`。加上 `--write` 才会在校验成功后替换源工作簿，随后运行 `npm run generate` 更新生成物。数据类型错误会指向源工作簿和出错单元格。含公式的工作簿可按主键查询，修改时用 Excel 重算并保存公式结果。

## 标准业务切片开发流程 (`Luban + Store → ViewModel → *Binding View`)

1. **编辑配置表**。在 `config-tables/` 中新增或编辑业务 Excel。新增表时，在 `project-settings/luban/__tables__.xlsx` 登记，`input` 填相对 `config-tables/` 的路径，如 `shop_items.xlsx`。需要打入特定资源包的表，通过 `forge.config.json` 的 `luban.dataRoutes` 指定输出目录。运行 `npm run generate` 导出。
2. **编写 Store 与 ViewModel**：
   - 在 `Store` 中使用 `signal` / `computed` 与 `PersistStore`（普通状态）或 `TransactionalPersistStore`（账本幂等状态）。
   - 在 `*ViewModel.ts` 中直接注入 `Store` 与 Luban `TbXxx` 表实例（**禁止包无状态 `*Service` 壳，禁止导入 `'cc'` 或 `@forge/runtime`**）。
3. **制作 Prefab 并生成 `*Binding.ts`**：
   - 在 Creator 中拼装 Prefab（根节点挂 `forgeMaskHost`，内容/动画面板子节点挂 `forgeContent` / `forgePanel`）。
   - 在 `project-settings/view-bindings.json` 登记字段路径并运行 `npm run generate` 自动生成 `*Binding.ts`（**禁止手写 `getChildByName` / `getChildByPath`**）。
4. **绑定视图与分包懒加载装配**：
   - 在所属分包的 `*ModuleEntry.ts` 注册视图。将专属配表加入视图的 `preloadAssets`，在 `createView` 中用 `parseLubanTable(TbXxx, assets.getSync(key), key.id)` 构表并注入。这样打开大厅时只加载大厅所需资源。
   - 视图用 `this.bindClick(button, handler)` 绑定按钮，当前会话负责输入锁与监听回收。跨视图重试购买或结算时复用发起动作时分配的订单号或局号。
