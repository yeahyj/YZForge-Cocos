# 创建、验证和升级游戏工程

## 选择起点

在 Forge 源码目录执行 `npm ci` 后选择一种模板。单独的项目名指向源码仓库的同级目录，也可以传完整路径。已有目录会被拒绝。加 `--dry-run` 仅返回目标路径和模板名。

| 命令                                                 | 启动内容                                               | 随附场景                     |
| ---------------------------------------------------- | ------------------------------------------------------ | ---------------------------- |
| `npm run forge -- create MyGame`                     | 空白首屏、说明弹窗、空的 Luban 注册表                  | `tests/scenarios/start.json` |
| `npm run forge -- create Lights --template puzzle`   | 九宫格，用独立 Store 和 ViewModel 实现翻转、完成与重置 | `tests/scenarios/start.json` |
| `npm run forge -- create Orchard --template orchard` | 现有果园、商店、钱包、分包和配置表                     | `tests/scenarios/shop.json`  |

空白和益智工程把默认域设为 `lobby`，只安装 `code-lobby` 和 `res-lobby`。创建器保留指向 `assets/forge` 的框架别名，补齐模板的应用契约和 Luban 类型入口，同步生成 `import-map.json` 和 `tsconfig.json` 的映射。源工程新增的业务别名、业务测试及其辅助脚本留在原工程。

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

`verify` 包含全部项目测试。源码和生成的工程都可用 `npm run test:framework` 单独运行本地已有的框架测试。源码工程的 `tests/projects.test.ts` 还会检查三种模板的实际创建、分包、视图、存档隔离及定制源码对模板的影响。

维护框架时，请在 [framework-tests.mjs](../tools/forge/framework-tests.mjs) 的 `frameworkTests` 登记新增的框架测试，在 `frameworkHelpers` 登记它们依赖的辅助脚本。路径相对于 `tests/`，例如 `helpers/memory-node-host.ts`。空白和益智模板按这两份清单复制测试及依赖。普通业务测试直接写入本项目的 `tests/`，由 `npm test` 和 `npm run verify` 执行。

从 `Bootstrap.scene` 启动浏览器预览后，执行 `npm run test:preview`、`npm run test:devtools` 和 `npm run test:input`。也可以通过 `FORGE_SMOKE_URL` 指定当前工程的本机预览地址。益智回放会依次点击左上、中心、下中，断言三步全亮，再重新开始。构建成品与编辑器预览分开验收。

## 修改自己的游戏

- 在 `assets/boot/Project.ts` 组装依赖、注册加载器、指定首屏。`GameRoot.ts` 管理场景初始化和失败清理。
- 分包按 `forge.config.json` 的 `layout.features`、`layout.resourceBundles` 和 `layout.defaultDomain` 声明。每个视图域有明确的安装入口，跨包共享键放在 `assets/code/shared/contracts`。修改首屏后，一并更新 `preview` 和回放用例。
- `config-tables` 放业务工作簿，在 `project-settings/luban/__tables__.xlsx` 注册。空项目第一次加表后照常执行 `npm run generate`。
- [AI 命令](ai-tools.md) 支持按符号追踪依赖、查看真实用例和生成验证计划。[玩家、存档槽与导航](sessions.md) 介绍账号切换、返回栈和串行弹窗。

## 框架升级

在目标项目运行 `npm run forge -- version` 查看当前版本和基线。关闭目标工程的 Creator，确认改动已备份，再在新版 Forge 源码仓库执行以下命令。

```bash
npm run forge -- upgrade ../MyGame
npm run forge -- upgrade ../MyGame --write
```

默认只比较。受管范围为 `assets/forge` 及其根元数据、`tools/forge` 中的通用脚本和 `extensions/forge-release`。升级器比较新版、本地内容与 `forge.lock.json` 的 SHA-256 基线，保留已有元数据。基线为空、目标版本更高、发现本地编辑、文件丢失、同名冲突或新版移除旧文件时停止，先查看诊断并手工合并。普通写入异常会尝试回滚，断电或进程强制退出后请核对工作树与锁文件。

工程入口、业务、资源、测试、npm 依赖、别名和渠道配置由项目维护。新版有相关变更时需要手工合并。升级完成后重新打开 Creator，执行生成、全量验证和本项目的回放。
