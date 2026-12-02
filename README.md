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
luban/                            # Luban 配表工程 (luban.conf + Defines/ + Data/__tables__.xlsx 与业务 Excel 表)
project-settings/                 # 强类型节点绑定清单 (view-bindings.json) 与视图角色约束 (view-roles.json)
tools/
├── forge/                        # Forge CLI (Luban 导表桥接 / 强类型绑定生成 / 架构静态门禁 / 分包预算审计 / MCP)
└── luban/                        # Luban 5.1.0 执行程序 (bin/) 与按需便携 .NET 8 运行时 (.dotnet/, 已在 git 中忽略)
tests/                            # 纯 Node 秒级单元测试 (框架原语 + Luban 配置加载 + 示范业务切片全链路)
```

## 快速上手命令

```bash
# 0. 若新机器未装 .NET 8 Runtime，一键自动准备便携 .NET 8 + Luban 5.1.0
npm run luban:setup

# 1. 运行 Luban 导表 (luban/Data/*.xlsx -> cfg/schema.ts + 分包 config/*.json) 并生成 Prefab 强类型绑定 (*Binding.ts)
npm run generate

# 2. 运行 Forge 架构、跨包隔离、Luban --strict 外键/类型校验与预制体绑定门禁
npm run check

# 3. 运行纯 Node 单元测试 (无需启动 Cocos 编辑器即可测试 Store / ViewModel / Luban / Simulation)
npm test

# 4. 完整门禁验收 (ESLint + Prettier + Forge Check + TypeScript + Node Tests)
npm run verify
```

## 标准业务切片开发流程 (`Luban + Store → ViewModel → *Binding View`)

1. **Luban 配表（如需配置）**：在 `luban/Data/` 新增或编辑 `.xlsx` 并在 `__tables__.xlsx` 注册（战斗专属表可在 `forge.config.json` 的 `luban.dataRoutes` 路由到 `assets/res/battle/config`），执行 `npm run generate`。
2. **编写 Store 与 ViewModel**：
   - 在 `Store` 中使用 `signal` / `computed` 与 `PersistStore`（普通状态）或 `TransactionalPersistStore`（账本幂等状态）。
   - 在 `*ViewModel.ts` 中直接注入 `Store` 与 Luban `TbXxx` 表实例（**禁止包无状态 `*Service` 壳，禁止导入 `'cc'` 或 `@forge/runtime`**）。
3. **制作 Prefab 并生成 `*Binding.ts`**：
   - 在 Creator 中拼装 Prefab（根节点挂 `forgeMaskHost`，内容/动画面板子节点挂 `forgeContent` / `forgePanel`）。
   - 在 `project-settings/view-bindings.json` 登记字段路径并运行 `npm run generate` 自动生成 `*Binding.ts`（**禁止手写 `getChildByName` / `getChildByPath`**）。
4. **绑定视图与分包懒加载装配**：
   - 在所属分包的 `*ModuleEntry.ts` 中通过 `acquireLubanTable(assets, key, TbXxx, rootScope)` 按需加载配置并注册到 `ctx.ui.register(...)`。
