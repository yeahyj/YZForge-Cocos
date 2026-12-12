# 用 Forge CLI 定位代码和验证改动

在项目根目录执行命令。CLI 输出 JSON，`ok` 和退出码表示成功与否，`summary` 提供结构化结果，`diagnostics` 提供错误码、位置和修复建议。脚本建议直接运行 `node tools/forge/cli.mjs`，也可使用 `npm run --silent forge --`。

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

一次查询最多返回 32 个符号、40 行引用或 12 行示例。用 `total` 和 `referenceCount` 判断是否需要缩小查询范围。符号以顶层导出为单位，类成员通过 `api` 查看。例如 `npm run forge -- api ViewBindings` 会列出构造器声明的公开属性 `owner`，`readonly: true` 表示它只读。普通构造参数和私有、受保护的字段不会单列成公开属性。

## 选择测试

```sh
npm run forge -- impact simulation-clock.ts
npm run forge -- impact storage-archive.ts
npm run forge -- test "@forge/core#FixedStepClock" --dry-run
npm run forge -- test simulation-clock.ts
```

`impact` 和 `test` 使用同一张依赖图。图覆盖 `assets/` 与 `tests/` 的 TypeScript 源文件，以顶层声明为单位跟踪函数、类、类型、别名、具名转导出和 `export *`。例如从同一入口分别导入时钟和存档的测试可以分开选择。命名空间、纯副作用导入及字面量动态导入按整个依赖模块计算。视图还会关联注册入口、绑定、Prefab、表和声明的测试。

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
