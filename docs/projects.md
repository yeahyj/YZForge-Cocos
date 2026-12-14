# 创建、验证和升级游戏工程

## 选择起点

在 Forge 源码目录执行 `npm ci` 后选择一种模板。单独的项目名指向源码仓库的同级目录，也可以传完整路径。已有目录会被拒绝。加 `--dry-run` 仅返回目标路径和模板名。

| 命令                                                  | 启动内容                                                 | 随附场景                     |
| ----------------------------------------------------- | -------------------------------------------------------- | ---------------------------- |
| `npm run forge -- create MyGame`                      | 空白首屏、说明弹窗、空的 Luban 注册表                    | `tests/scenarios/start.json` |
| `npm run forge -- create Lights --template puzzle`    | 九宫格，用独立 Store 和 ViewModel 实现翻转、完成与重置   | `tests/scenarios/start.json` |
| `npm run forge -- create TideMail --template courier` | 《潮汐邮航》，三段航程、限步收信、潮汐、礁石和跨航程撤销 | `tests/scenarios/start.json` |
| `npm run forge -- create Orchard --template orchard`  | 现有果园、商店、钱包、分包和配置表                       | `tests/scenarios/shop.json`  |

空白、点灯和邮航工程把默认域设为 `lobby`，只安装 `code-lobby` 和 `res-lobby`。创建器保留指向 `assets/forge` 的框架别名，补齐模板的应用契约和 Luban 类型入口，同步生成 `import-map.json` 和 `tsconfig.json` 的映射。源工程新增的业务别名、业务测试及其辅助脚本留在原工程。

创建器按清单复制源码与 Creator 生成的资源，重新生成绑定，在目标目录旁暂存完整工程，成功后改名。新工程保留预制体与脚本间的 UUID 引用，分配新的项目 UUID 和独立存档前缀。请勿把整个模板的 assets 再导入同一项目。

## 启动与验证

进入新工程，执行 `npm ci`。Luban 需要 .NET 8。未安装时执行 `npm run luban:setup`。在 Creator 3.8.8 打开项目，等待导入和 `temp/declarations` 生成完毕。Creator 的本地 MCP 配置、缓存和依赖目录由各工程自行生成。

```bash
npm run generate
npm run verify
npm run test:framework
npm run forge -- explain
npm run forge -- new popup lobby.help --empty --dry-run
```

`verify` 包含全部项目测试。源码和生成的工程都可用 `npm run test:framework` 单独运行本地已有的框架测试。源码工程的 `tests/projects.test.ts` 还会检查四种模板的实际创建、分包、视图、存档隔离及定制源码对模板的影响。

邮航模板沿用点灯的九格预制体，玩法独立。依次阅读 `CourierStore.ts`、`CourierViewModel.ts` 和 `LobbyStartPage.ts`。每程点击高亮水域，收齐两封信并驶入灯塔。点击船可撤销，途中重开需要确认。生成工程中的 `tests/courier.test.ts` 覆盖每一步的还原，`npm run forge -- replay tests/scenarios/start.json` 检查取消重开、撤销、24 步通关与重新开始。

维护框架时，请在 [framework-tests.mjs](../tools/forge/framework-tests.mjs) 的 `frameworkTests` 登记新增的框架测试，在 `frameworkHelpers` 登记它们依赖的辅助脚本。路径相对于 `tests/`，例如 `helpers/memory-node-host.ts`。空白、点灯和邮航模板按这两份清单复制测试及依赖。普通业务测试直接写入本项目的 `tests/`，由 `npm test` 和 `npm run verify` 执行。

从 `Bootstrap.scene` 启动浏览器预览后，执行 `npm run test:preview`、`npm run test:devtools` 和 `npm run test:input`。也可以通过 `FORGE_SMOKE_URL` 指定当前工程的本机预览地址。益智回放会依次点击左上、中心、下中，断言三步全亮，再重新开始。构建成品与编辑器预览分开验收。

## 修改自己的游戏

- 在 `assets/boot/Project.ts` 组装依赖、注册加载器、指定首屏。`GameRoot.ts` 管理场景初始化和失败清理。
- 分包按 `forge.config.json` 的 `layout.features`、`layout.resourceBundles` 和 `layout.defaultDomain` 声明。每个视图域有明确的安装入口，跨包共享键放在 `assets/code/shared/contracts`。修改首屏后，一并更新 `preview` 和回放用例。
- `config-tables` 放业务工作簿，在 `project-settings/luban/__tables__.xlsx` 注册。空项目第一次加表后照常执行 `npm run generate`。
- [AI 命令](ai-tools.md) 支持按符号追踪依赖、查看真实用例和生成验证计划。[玩家、存档槽与导航](sessions.md) 介绍账号切换、返回栈和串行弹窗。

## 框架升级

在目标项目运行 `npm run forge -- version` 查看当前版本和基线。升级前关闭目标工程的 Creator，提交或备份未保存的改动。在新版 Forge 源码目录预览升级，检查报告后再写入。

```bash
npm run forge -- upgrade ../MyGame
npm run forge -- upgrade ../MyGame --write
```

### 阅读升级报告

| 字段                 | 需要核对的内容                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `summary.files`      | 受管文件的创建、更新、接管和元数据保留。受管范围包括 `assets/forge` 及根元数据、`tools/forge` 中的通用脚本和 `extensions/forge-release`。 |
| `summary.migrations` | 将补入 `import-map.json` 和 `tsconfig.json` 的缺失框架别名。                                                                              |
| `summary.api`        | 按 `@forge/入口#导出名` 列出 `added`、`removed` 和 `changed`。签名变化显示首处差异附近的新旧声明。                                        |
| `summary.advice`     | 列出 npm 脚本、依赖、引擎要求、启动入口、测试和辅助脚本的差异，供手工合并。                                                               |
| `summary.integrity`  | 写入后重新核对的受管文件数量、项目文件以及版本锁。                                                                                        |

升级器检查 SHA-256 基线。发现本地修改、同名冲突、受管文件缺失、新版本移除文件或降级请求时，先处理诊断再重试。已有 Creator 元数据、业务代码、启动入口、测试、辅助脚本、配置表、npm 依赖及渠道配置均由项目自行维护。

升级器仅补齐缺失的 `@forge/` 映射，保留业务别名和 TypeScript 注释。遇到同名冲突、解析基准不在项目根目录、无法安全读取的父配置，或新增本地 `paths` 会遮蔽继承的业务映射时，整批写入会停止。请按诊断手工合并映射，确认 Creator 和 TypeScript 指向相同脚本后重试。写入完成前会再次检查有效映射。

公开接口报告在内存中比较直接映射入口的 TypeScript 声明，包含转导出、重载、公开成员及其引用的框架内部类型。分析不执行目标项目脚本或编译器插件。实现行为、运行时资源和依赖外部引擎推导的类型仍需实际验证。

### 处理中断

写入前会在目标目录创建带校验和的 `.forge-upgrade.lock` 和配套的 `.forge-upgrade-*` 备份目录。目标文件系统需要支持硬链接，预览不受此限制。普通写入异常或校验失败时自动尝试恢复。进程中断后如提示 `FORGE_UPGRADE_RECOVERY_REQUIRED`，确认先前的升级进程已退出，保留锁和备份目录，在同一份新版源码中运行下列命令。

```bash
npm run forge -- upgrade ../MyGame --recover
npm run forge -- upgrade ../MyGame --recover --write
```

第一条命令只预览需要还原和撤销的文件。第二条命令回到升级前的状态，恢复中再次中断可重复执行。恢复会同时检查内容和文件身份。即使另一个进程创建了内容相同的文件，只要无法确认由本次升级安装，恢复就会停止。请先单独备份并核对冲突文件，将冲突路径恢复到升级前的状态后重试。仅撤销升级实际创建且当前为空的目录。

如果报告只有 `FORGE_UPGRADE_CLEANUP_WARNING` 警告，升级或恢复已完成，`summary.written` 保留实际写入项数。检查 `summary.cleanupDirectory` 中的遗留备份，确认无需保留后手工清理。备份中可能有指向已安装文件的硬链接，请勿编辑其内容。

升级成功后按 `summary.advice` 核对项目专属配置与测试，再用 Creator 打开目标工程，执行 `npm run generate`、`npm run verify` 和项目回放。
