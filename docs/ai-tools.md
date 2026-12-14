# 用 Forge CLI 定位代码和验证改动

在项目根目录执行命令。CLI 输出 JSON，`ok` 和退出码表示成功与否，`summary` 提供结构化结果，`diagnostics` 提供错误码、位置和修复建议。脚本建议直接运行 `node tools/forge/cli.mjs`，也可使用 `npm run --silent forge --`。

## 接手工程

```sh
npm run --silent forge -- context
npm run --silent forge -- capabilities
```

先用不带目标的 `context` 查看本工程的启动文件、默认业务域、粗粒度分包、注册视图、Luban 路由、生成物边界和有效的回放文件。直接从 `summary.commands` 取当前工程的首屏计划、新弹窗预览和回放命令。命令只在有相应配置或文件时提供。若首屏未注册，先按 `FORGE_CONTEXT_HOME_MISSING` 核对 `forge.config.json` 的 `preview.home` 和分包入口。

`capabilities` 返回命令和参数、可用套件，以及每个公开入口的值导出和纯类型导出。`summary.project` 列出本地可见的 Creator 类型声明、编辑器连接配置、模板源文件与框架锁文件。两条命令都只读且不会连接 Creator。实际编辑前用 `npm run forge -- doctor --editor` 核实编辑器当前打开的工程。

## 从问题找到实现

以模拟时钟为例，先确认公开接口、实际调用方式和需要修改的文件。

```sh
npm run forge -- api
npm run forge -- api "@forge/core#FixedStepClock"
npm run forge -- symbols FixedStepClock
npm run forge -- examples FixedStepClock
npm run forge -- context FixedStepClock
npm run forge -- plan simulation-clock.ts
```

| 命令                 | 适合回答的问题                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `api [入口或导出名]` | 项目暴露了哪些 `@forge/` 入口？指定入口可列出该入口的全部导出，指定导出可查看类型、注释及类或接口自身声明的公共成员。 |
| `symbols <名称>`     | 在哪里定义和引用？按 TypeScript 导出名称、重命名和声明查找，优先精确匹配，找不到时忽略大小写做子串搜索。              |
| `examples <名称>`    | 现有测试或应用代码如何使用？返回真实引用行，测试示例附运行命令。                                                      |
| `context <目标>`     | 应该先读哪些代码？返回声明和生命周期方法的位置、直接导入、业务依赖、生成文件和验证命令。                              |
| `plan <目标>`        | 要修改、复查和重新生成哪些文件？查看 `author`、`review`、`generated`、`verify`。命令只读。                            |

目标可用视图 ID、项目路径、唯一文件名、导入别名或唯一导出名。名称冲突时使用 `路径#导出名`，例如 `"assets/forge/core/simulation-clock.ts#FixedStepClock"`。脚本中建议给带 `#` 或 `@` 的参数加引号。生成的绑定类由 Creator 中的 Prefab 决定，表数据和 schema 来自 Luban。按计划中的提示修改源资产，保留原有 UUID。

`plan` 的 `author` 给出应编辑的源文件，`review`、`affected` 和 `registrations` 分别列出直接复查点、传递影响和视图注册入口。`editor.required` 为真时，先核对 `editor.prefabs` 和编辑器连接。按 `steps` 核实前置条件，编辑后执行 `verify` 中的验证命令。

表查询支持源工作簿、导出的 JSON、投影 JSON 和 schema 中的表类。用 `npm run forge -- table` 确认本项目已有工作簿，把路径交给 `plan`、`impact` 和 `test --dry-run`。三者共用同一组数据依赖，能唯一定位的源文件会出现在 `table.workbook`，修改计划的 `author` 指向该文件。

| 字段            | 用途                                                           |
| --------------- | -------------------------------------------------------------- |
| `table.outputs` | 同一工作簿生成的已知源表和投影 JSON                            |
| `directViews`   | 使用当前 JSON 的视图。查询整个工作簿或表类时，列出源表的使用方 |
| `relatedViews`  | 该工作簿其他输出涉及的视图，和直接使用方合起来构成 `views`     |
| `typeOnlyViews` | 只沿生成代码的依赖关系查到的视图，尚无直接使用该份数据的证据   |
| `tests`         | 同时覆盖数据和生成类型的关联测试。执行工作簿的定向测试一次即可 |

若投影受影响，另查 `forge.config.json` 的字段映射。用 `summary.commands.fuzz` 预览随机测试动作，先核实本项目声明的首屏、打开按钮和弹窗关闭按钮。浏览器里遇到问题时可直接读取 [F8 面板导出的诊断包](devtools.md)。

一次查询最多返回 32 个符号、40 行引用或 12 行示例。用 `total` 和 `referenceCount` 判断是否需要缩小查询范围。符号以顶层导出为单位，类成员通过 `api` 查看。例如 `npm run forge -- api ViewBindings` 会列出构造器声明的公开属性 `owner`，`readonly: true` 表示它只读。普通构造参数和私有、受保护的字段不会单列成公开属性。

## 预览和应用确定的修复

```sh
npm run forge -- fix
npm run forge -- fix --write
npm run forge -- check
```

`fix` 默认只预览，等同于 `fix --dry-run`。核对 `summary.changes` 和 `summary.skipped` 后再加 `--write`。只处理以下文本。

- 从 `tsconfig.json` 补齐 `import-map.json` 缺失的别名。仅采纳指向项目内现有脚本或目录的单一映射。已有映射冲突、多个候选或路径不确定时保留原值并提示人工处理。
- 更新 `AGENTS.md` 和 `forge-authoring` 技能中的当前工程信息。仅更新带 `forge:project` 标记且摘要匹配的项目段落。团队说明可自由添加在标记之外，工具会保留未标记的文件和手工编辑过的段落。

遇到重复 JSON 键或不安全的文件链接时停止写入。写入前会再次检查原文，逐文件替换，已完成的文件列在 `summary.written`。执行后复查差异并运行项目检查。`fix` 不改动游戏代码、工作簿、序列化资源或 `.meta`，也不会调用 AssetDB。

两条命令 `fix --write` 和 `check --fix` 共用别名预检和替换流程。后者继续执行绑定更新和检查，保留协作指南原文。请确保 `baseUrl` 或定义 `paths` 的配置目录对应项目根目录。工具使用 TypeScript 解析项目内的继承配置，遇到无法解析的继承文件或非根解析基准时停止别名修复。新工程首次打开 Creator 前可缺少 `./temp/tsconfig.cocos.json`。

## 选择测试

```sh
npm run forge -- impact simulation-clock.ts
npm run forge -- impact storage-archive.ts
npm run forge -- test "@forge/core#FixedStepClock" --dry-run
npm run forge -- test simulation-clock.ts
```

`impact` 和 `test` 使用同一张依赖图。图覆盖 `assets/` 与 `tests/` 的 TypeScript 源文件，以顶层声明为单位跟踪函数、类、类型、别名、具名转导出和 `export *`。例如从同一入口分别导入时钟和存档的测试可以分开选择。命名空间、纯副作用导入及字面量动态导入按整个依赖模块计算。视图还会关联注册入口、绑定、Prefab、表和声明的测试。

用 `new gameplay` 新建玩法后，可直接运行生成结果中 `summary.commands.test` 给出的测试命令。它按生成的测试文件路径定位，未注册视图的独立玩法也可使用。

模块初始化期间执行的调用、构造或赋值可能改变共享状态。例如 `const registration = registry.set(key, value)` 改变了另一个导出函数查询到的数据。分析时会保守纳入该模块其他导出的使用方。只在函数体内执行的延迟调用仍按声明跟踪。

同一分包里的页面可以共同依赖 `ModuleEntry` 导出的上下文类型。修改上下文契约时，分析会继续追踪到使用它的页面。仅修改一个页面时，不会因为它和其他页面在同一处注册就扩大选择范围。

- `direct` 列出直接依赖目标的文件，`affected` 包括目标和传递影响，`tests` 列出选中的 Node 测试文件。
- `preview` 列出视图声明的预览验证项。Node 测试不会启动 Creator 或浏览器。
- `unresolved` 列出包含非字面量动态导入等无法静态确定目标的文件。分析资产时保守纳入依赖这些加载器的调用方。测试文件中无法确定的导入单独列出，`validate --changed` 会将相应测试纳入执行范围。
- `test --dry-run` 只预览选择结果。实际运行要求进程成功且至少一项通过。缺少关联测试、全部跳过或执行失败都会报告错误。

## 变更验证与故障定位

```sh
npm run forge -- validate --changed --dry-run
npm run forge -- validate --changed
npm run forge -- diagnose
```

`validate --changed` 合并 Git 已暂存、工作区和未跟踪文件。根据 `summary.mode` 判断验证范围。

| 模式      | 实际范围                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clean`   | 没有发现工作区改动，跳过验证步骤。                                                                                                                   |
| `changed` | 对改动的 TypeScript 文件执行 ESLint 和 Prettier，执行整个项目的 Forge 检查、两组 TypeScript 检查和受影响测试。包含不确定动态依赖的测试文件也会执行。 |
| `full`    | 运行全量检查和测试。Git 不可用、删除文件、改动超出图范围、无法确定应用依赖或找不到对应测试时，`fallback` 给出原因。省略 `--changed` 也会全量验证。   |

`diagnose` 汇总 `doctor`、项目检查和两组 TypeScript 检查，某一步失败时会继续收集其他诊断。先读 `summary.groups` 的错误码、计数和示例位置，再看原始 `diagnostics`。需要检查编辑器连接时单独执行 `doctor --editor`。

在 Windows 等路径大小写不敏感的系统上，分包检查会将 TypeScript 解析到的目标还原成磁盘上的脚本路径，再判断跨包依赖和启动层的间接导入。编写导入时请与真实文件名保持一致，以便在大小写敏感的构建机上正常解析。

修改代码、绑定或配表后，按项目门禁依次运行 `npm run generate` 和 `npm run verify`。涉及实际渲染、交互或生命周期时再运行对应的预览测试。
