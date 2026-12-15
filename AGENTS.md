# YZForge-Cocos 项目协作规则 (Forge Next + Luban 标准模板)

本项目基于 **Cocos Creator 3.8.8**、**Forge Next** 客户端架构与 **Luban 5.1.0** 配表管线（Node `^22.13.0 || >=24.0.0`）。

## 1. 四根物理目录与粗粒度分包边界

`assets/` 仅保留 4 个顶层目录，严禁新增散落根目录：

| 目录            | 归属分包                                           | 职责与铁律                                                                                                                                                                                                                                                                                          |
| :-------------- | :------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets/forge/` | `main`                                             | 框架内核 `@forge/core`（**100% 零引擎依赖**）、宿主运行时 `@forge/runtime` 与通用模拟套件 `@forge/kits/*`。**严禁写入任何游戏业务代码**。                                                                                                                                                           |
| `assets/boot/`  | `main`                                             | 单场景启动入口 `Bootstrap.scene` + `GameRoot.ts`。**严禁静态值导入 `lobby` 或 `battle` 业务实现**（`FORGE_BOOT_IMPORTS_FEATURE_BUNDLE`），一律经 `UIManager.registerBundleLoader` 按需懒加载。                                                                                                      |
| `assets/code/`  | 契约在 `main`，业务在 `code-lobby` / `code-battle` | `shared/contracts/` 仅存放跨包 `ViewKey`、`AssetKey`、轻量契约与 Luban 生成的零引擎 `cfg/schema.ts`（`@code/shared/contracts/cfg/schema`）；`lobby/` 与 `battle/` 之间**严禁任何直接的值导入或类型导入**（`FORGE_CROSS_BUNDLE_IMPORT`）；子目录严禁开启细碎子包（`FORGE_MICRO_BUNDLE_FORBIDDEN`）。 |
| `assets/res/`   | `res-lobby` / `res-battle`                         | 预制体、Luban 导出的分包 JSON 配置表（按 `forge.config.json` 的 `luban.dataRoutes` 路由至所属资源分包）、贴图与音频资源。                                                                                                                                                                           |

## 2. 标准三层数据流（反过度设计与反过度防御）

每个垂直业务切片严格采用 **`Signal Store → ViewModel → *Binding View`** 三层，不加多余中间层：

1. **禁止无状态 `*Service` 透传壳**：`ViewModel` 直接构造注入所需的 `Signal Store`（如 `AccountStore`）与 Luban 表实例（如 `TbShopItems` / `TbCrops`），严禁为了“分层仪式感”在 Store 外再包一层纯转发的 `*Service` 类。
2. **禁止 `import * as` 过程式碎文件**：状态与修改方法内聚在同一个高内聚 `Store` 或领域会话类（如 `OrchardSimSession`）中；单文件上限 500 行，仅在出现独立子职责时按子模块拆分，严禁把一个 150 行类拆成 `*-state.ts` + `*-ops.ts` 过程式函数袋。
3. **统一单一 Luban 配表管线**：
   - 业务配置表统一放在 `config-tables/`，Excel 页签用业务名称。在 `project-settings/luban/__tables__.xlsx` 注册新表，`input` 填写相对 `config-tables/` 的路径，`full_name` 供代码和 CLI 使用。`project-settings/luban/` 维护导表配置与类型定义。生成的 `assets/code/shared/contracts/cfg/schema.ts` 和 `assets/res/**/config/*.json` 由 Luban 更新。
   - 运行期按需使用 `@forge/runtime` 的 `acquireLubanTable(assets, key, TbXxx, scope)`（单表分包懒加载，避免阻塞首屏）或 `acquireLubanTables(assets, map, Tables, scope)`（多表并行加载并自动执行跨表 `_ref` 引用绑定）。
4. **禁止重复防御校验（只在外部输入边界校验一次）**：
   - 本地磁盘存档（`PersistKey.validate` / `openLedger.validateState`）、网络响应、Luban 导表期（`--strict`）与 JSON 资产加载边界（`unwrapLubanJson`）在**进入系统的边界做一次校验**。
   - 系统内部模块传参信任 TypeScript 严格类型与 `ReadonlySignal`，严禁在内部 getter/helper 里反复写防御性类型判断或深拷贝。
5. **零手写路径查找，统一使用生成绑定类**：
   - 在 Creator 将视图挂在 Prefab 根节点。`npm run forge -- bind` 根据该 Prefab 的节点前缀与实际组件生成相邻的 `*Binding.ts`，业务视图继承它。`btn_play` 生成 `btnPlay: Button`，静态装饰节点用普通名称，绑定字段名在本视图内唯一。
   - **严禁手写 `getChildByName`、`getChildByPath`、`find` 或 `resolveBoundNode`**（`FORGE_BINDING_UNTYPED`）。
   - Prefab 根节点承载遮罩。启用默认弹窗动效时将 `forgePanel` 指向内部面板，指定 `forgeContent` 时选择本视图内的子节点。门禁检查嵌套 Prefab 和 Variant 的实际引用。切片在组件旁声明 `definePage` / `definePopup`，所属分包入口显式调用 `registerViews`。
6. **单向响应式与生命周期归属**：
   - `*ViewModel.ts` 保持 **100% 零 `'cc'` 与零 `@forge/runtime` 依赖**（`FORGE_VIEWMODEL_UI_DEPENDENCY`），可在纯 Node 环境通过 `parseLubanTable` 秒级单测。
   - 经济账本走 `TransactionalPersistStore.openLedger` + `commitReceipt` 原子幂等提交；外围普通键值走帧末合并 `PersistStore`。
   - 所有 `effect`、点击监听、资源租约、定时器与红点（`RedDotEngine`）必须挂接至明确 `Scope`（`session.scope` / `session.visualScope` / `this.scope`）。
   - 优先直接使用 `@forge/runtime` 内置能力（`UIManager`、`ToastQueue`、`RedDotEngine`、`VirtualListEngine`、`NodePool`、`AndroidBackRouter`），不重复造业务轮子。

## 3. Cocos Creator 资源与门禁红线

- **禁止手改引擎序列化与元数据**：严禁直接手改已有 `.scene`、`.prefab` 或 `.meta` 文本，严禁删文件重导换 UUID；运行期在 Cocos Creator 打开项目时通过 `npm run mcp -- ...` 操作 AssetDB。
- **别名严格镜像**：`import-map.json` 与 `tsconfig.json` 的 `@*` 路径别名必须严格一致，非纯类型导入必须指向显式 `.ts` 后缀以兼容 Creator 3.8 SystemJS。
- **每个 `.ts` 最多 1 个 `@ccclass`**：避免 Creator 脚本 UUID 绑定冲突（`FORGE_MULTIPLE_CCCLASS_IN_FILE`）。
- **结构化静态门禁**：修改配表、绑定或代码后执行 `npm run generate` 与 `npm run verify`（依次执行 `eslint`、`prettier --check`、`forge check` 含 Luban `--strict` 校验与过期检测、`tsc --noEmit` 与 Node 单元测试），确保零警告、零诊断通过。

## 4. 代码审查与简化

- 审查以当前需求、公开契约和实际调用路径为依据。复查历史改动时先看它解决的问题和回归测试，区分仍存在的缺陷、已修复的问题和可选改进。同一根因只报一次。对已接受的取舍，只有出现新证据或需求变化时才重新评估。允许结论为**没有需要修复的问题**。
- 对每个候选问题先回答五个问题。正常使用能否触发？违反哪条明确约定？谁会受到什么影响？修复会增加多少状态、分支和维护成本？能否用更简单的方案解决？
- 按影响排序，给出代码位置、触发条件、预期与实际结果，以及复现步骤、失败测试或可核实的调用链。缺少证据时标明待验证，避免把推测列为已确认缺陷。项目门禁违规单列，仍须遵守第 1 至 3 节。

| 等级 | 判断依据                             | 默认处理                 |
| :--- | :----------------------------------- | :----------------------- |
| P0   | 正常流程崩溃、数据丢失或严重经济错误 | 必须优先修复             |
| P1   | 常规使用可触发的明确功能错误         | 应修复                   |
| P2   | 有实际需求、影响有限的边界缺陷       | 权衡影响与修复成本后决定 |
| P3   | 极端条件下的风险或可选健壮性增强     | 记录条件，默认不改       |
| 建议 | 风格、个人偏好或尚无需求的扩展       | 与缺陷分开，默认不改     |

只要求审查时先报告结论。获授权修复或简化时，优先删除重复逻辑、复用现有能力。保留有实际用途的边界校验、兼容性和生命周期保护，用原场景及回归测试验证行为。避免为假设需求新增抽象、配置和兜底分支。

## 5. 常用技能索引

- 新增业务切片、Luban 配表导出、Prefab 前缀绑定生成与诊断修复：查阅 [forge-authoring](.agents/skills/forge-authoring/SKILL.md)
- Creator 场景/预制体编辑、UI 适配与 MCP 交互：查阅 [forge-cocos-mcp](.agents/skills/forge-cocos-mcp/SKILL.md)
