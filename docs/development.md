# 从一个新项目开始

Forge 提供宿主生命周期、响应式状态、分包、存档和可选的玩法套件。果园、商店、金币和所有界面风格都属于示例。新项目复用 `assets/forge/`，从 [Project](../assets/boot/Project.ts) 替换首屏、存档命名空间和分包上下文，在 [BootFeedback](../assets/boot/BootFeedback.ts) 替换提示样式。选用一项能力时可以直接导入对应入口。

可直接[创建空白、点灯、邮航或果园工程](projects.md)，再用 [AI 开发工具](ai-tools.md) 查询当前项目中的真实符号和测试。

## 为人和 AI 定位代码

在工程根目录运行。CLI 在标准输出返回 JSON，先看 `ok`，再读 `summary` 和 `diagnostics`。失败时进程也返回非零状态。

```sh
npm run --silent forge -- context
npm run --silent forge -- capabilities
npm run --silent forge -- doctor
npm run --silent forge -- explain
npm run --silent forge -- impact FixedStepClock
npm run --silent forge -- test FixedStepClock --dry-run
```

- `context` 列出当前工程的分包、视图和回放。先从 `summary.commands` 取本工程的示例命令，再用 `capabilities` 查公开入口与 CLI 参数。
- `doctor` 检查 Node、Creator 类型文件、.NET 8、Luban 和别名。加 `--editor` 时校验连接的项目路径。`nearLimit` 列出已达 400 行的脚本，方便评估是否存在独立职责。
- `explain` 不带参数列出视图。`--context` 给出入口、组件、源码行号、导入、绑定、Prefab、表、相关业务文件与验证命令。先读 `landmarks` 和 `business`，按需展开源码。
- `impact` 可传视图 ID、模块文件名或路径。它追踪可解析的静态依赖、字面量动态导入和视图声明的资源与测试。反射、运行时拼接路径和未声明的外部依赖需要单独检查。
- `test` 可接受唯一的短名称。存在歧义时使用完整 ID 或路径。它只执行关联 Node 测试，`preview` 单列需要 Creator 的检查。全部跳过或全部标为 TODO 时，命令返回 `FORGE_TEST_NOT_RUN`，可查看 `summary.result.counts` 和 `summary.result.output`。提交前仍运行 `npm run generate` 和 `npm run verify`。

## 创建功能

以下命令以三个内置模板都有的 `lobby` 域为例。自定义工程应先从 `context` 的 `summary.features` 选择已有的业务域。

```sh
npm run forge -- new popup lobby.settings --dry-run
npm run forge -- new page lobby.results
npm run forge -- new slice lobby.collection --layer popup
npm run forge -- new store PlayerStore
```

这些命令只返回计划。检查 `files`、`registration`、`tests` 后，在打开对应工程的 Creator 中执行写入命令。以下示例仅创建设置弹窗。

```sh
npm run forge -- new popup lobby.settings --write
npm run generate
npm run forge -- test lobby.settings
npm run verify
```

弹窗和页面会生成 Store、ViewModel、视图、绑定、契约、可点击的计数示例 Prefab、分包注册和测试。可以在持有 `ui` 的大厅视图中调用 `ui.open(LobbySettingsPopupKey, undefined, { owner: session.scope })`。生成器不会替你选择玩家从哪一个按钮进入。`slice` 默认生成页面，`store` 单独生成 Store 和测试，单独的类名使用 `layout.defaultDomain` 或第一个已声明的代码域。

写入前会检查目标路径、视图键、资源键和组件注册名。键值可以使用直接声明或从其他文件导入的字符串常量。若入口在注册后被其他编辑器改动，生成器会保留入口及其可能引用的文件，避免删除依赖。收到 `FORGE_NEW_ROLLBACK` 时，在 Creator 中按 `summary.retained` 核对保留的文件和入口，再运行 `npm run verify`。

## 最常用的 20 个入口

| 入口                     | 什么时候用                                                         |
| ------------------------ | ------------------------------------------------------------------ |
| `createCocosApp`         | 在启动组件中用根节点、父作用域和独立前缀取得应用服务。见下方示例   |
| `app.registerFeature`    | 为视图 ID 前缀登记分包，传入入口加载函数和上下文工厂               |
| `Scope.child`            | 让一个活动、窗口或请求的资源可以一起释放                           |
| `scope.own`              | 托管含同步 `dispose()` 的对象。事件解绑可用 `scope.onDispose`      |
| `signal`                 | Store 持有可写值，对外提供 `ReadonlySignal`                        |
| `computed`               | 在 ViewModel 中派生按钮、标题、可购状态                            |
| `effect`                 | 把多个信号同步到自定义表现，传入生命周期                           |
| `batch`                  | 合并一次同步操作产生的通知                                         |
| `defineViewKey`          | 在共享契约声明页面的参数、返回值和层级                             |
| `defineAssetKey`         | 用资源包、路径和类型声明资产                                       |
| `definePage`             | 在组件旁声明页面、表和准备逻辑                                     |
| `definePopup`            | 声明弹窗和缓存策略                                                 |
| `registerViews`          | 在所属代码包的 `install` 中注册整组视图                            |
| `ui.open`                | 打开并等待窗口关闭，按 `completed`、`cancelled`、`failed` 处理结果 |
| `this.bindClick`         | 绑定点击并遵循会话输入锁                                           |
| `this.bindText`          | 直接显示信号或同步派生的文字。更多见[视图绑定](view-bindings.md)   |
| `assets.acquire`         | 按作用域持有资源租约                                               |
| `acquireLubanTable`      | 为自定义生命周期按需取得一张表。页面可在声明的 `tables` 中列出依赖 |
| `app.persist`            | 保存普通偏好，帧末合并写入                                         |
| `app.storage.openLedger` | 为余额、库存或奖励状态创建幂等账本。见[存档 v2](save-v2.md)        |

应用入口从 `@forge/runtime/cocos-app` 导入。下面展示一个最小启动函数。保存时使用独占的根前缀，冒号前的第一段决定写锁，项目之间应使用不同的第一段。使用 `storageBackend` 覆盖后端时调用方负责写入权。

```ts
import type { Node } from 'cc';
import type { Scope } from '@forge/core';
import { createCocosApp } from '@forge/runtime/cocos-app';

export async function startApp(rootNode: Node, owner: Scope) {
    const app = await createCocosApp({ rootNode, owner, savePrefix: 'mygame:v1:' });
    app.preview?.probe('signals', () => ({ leases: app.assets.inspect().activeLeaseCount }));
    return app;
}
```

使用 `loadInstaller(bundle, entry)` 加载实现 `FeatureBundleInstaller<C>` 的入口类。安装失败会释放该次安装所拥有的资源，下次打开可重试。并发打开会等待整个安装完成，避免暴露半注册的窗口。不要在 `install` 中等待同一分包的 `ui.open`。首屏导航放在启动层。采用新别名后，如果当前 Creator 会话仍提示找不到模块，保存编辑器工作并重启项目以重载导入映射。

## 实时面板、检查和回放

先在 Creator 中打开 `Bootstrap.scene` 并启用浏览器预览。默认使用当前工程的本机预览地址，`CHROME_BIN` 可指定 Chrome 可执行文件。`npm run devtools` 和回放命令各自使用临时浏览器配置，结束后清理。保持命令启动的窗口打开，在同一项目的第二个终端执行 `inspect`，即可读取刚才的实际操作结果。

```sh
npm run devtools
npm run --silent forge -- inspect
npm run --silent forge -- context
npm run test:devtools
npm run test:preview
```

在 Creator 普通浏览器预览中，按 **F8** 或点击右上角的 **Forge · F8** 就能展开调试面板。需要在命令行读取同一会话时，使用 `npm run devtools` 打开独立窗口。可固定基线对比作用域、任务、窗口、信号和资源数量，再按编号定位引用。点“开始录制”后可收起面板操作游戏，结束后导出 JSON。录制覆盖主 Canvas 上符合 `btn_*` 命名的 Button 点击和当时的活动视图，手势、文本输入、外部 SDK 回调需要专门的测试。回放先排除被锁定的界面。多个按钮同名时，指定视图 ID，重复列表项再提供稳定键。仍有歧义时停止。请在一轮干净启动后开始录制，并在关键步骤加入业务断言。

`inspect` 输出脱敏的运行时快照和控件名。核对 `summary.connection`，其中 `devtools` 表示已打开的面板会话，`isolated-preview` 表示没有命令行连接时新建的隔离预览。`--url` 只接受本机 HTTP(S) 地址。`signals` 探针仅在回放校验时求值，面板和快照只统计探针数量。详见 [Forge DevTools](devtools.md)。

从 `context` 的 `summary.commands.replay` 复制本工程的回放命令，按需添加 `--screenshots temp/replays`。若没有现成回放，先用 `devtools` 录制。回放文件的 `version` 为 1，每个步骤使用一个操作。`repeat` 是唯一允许包含步骤列表的操作，最多重复 100 次，展开后总计不超过 1,000 步。下表演示格式，视图 ID 和控件名请使用当前预览中的实际值。

| 步骤                                                                | 等待或验证的结果                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `{"view":"<home-id>"}`                                              | 指定视图已激活且输入解锁                                                      |
| `{"absent":"<popup-id>"}`                                           | 窗口已经离开栈                                                                |
| `{"button":"btn_shop"}`                                             | 存在唯一启用的目标按钮                                                        |
| `{"click":"btn_shop"}`                                              | 按实际预览坐标派发鼠标输入，确认目标收到 Cocos 点击事件                       |
| `{"click":{"view":"ui.catalog","control":"btn_buy","item":"1002"}}` | 点击指定窗口内的列表项。视图内名称唯一时省略 `item`                           |
| `{"lifecycle":"back"}`                                              | 模拟返回。另支持 `resume` 连续派发隐藏、显示事件，`low-memory` 模拟低内存通知 |
| `{"label":{"name":"lbl_gold","text":"50"}}`                         | 激活的同名标签中有一个文本完全匹配                                            |
| `{"signal":{"name":"gold","equals":50}}`                            | `signals` 探针中指定的值与预期相等                                            |
| `{"frames":3}`                                                      | 至少经过指定的绘制帧数，范围为 1 到 600                                       |
| `{"checkpoint":"warm"}` / `{"balanced":"warm"}`                     | 在稳定时记录或比较资源租约、作用域、清理回调、任务、窗口、池和队列的数量      |
| `{"screenshot":"shop"}`                                             | 在本次运行目录保存 PNG，文件名只用字母、数字、横杠和下划线                    |

建议预热一次再记录基线，让 `keepOne` 视图可正常复用。计数一致不能证明整个堆都没有泄漏。回放失败会返回步骤和可取得的失败截图。`--screenshots` 限制在项目 `temp/` 内，并额外保存最终画面。真实界面回放使用实际帧时间，固定逻辑时间、随机种子及断点续播见 [replayTrace](optional-kits.md)。渠道乱序、取消与支付补单见[模拟渠道](channel-testing.md)。
