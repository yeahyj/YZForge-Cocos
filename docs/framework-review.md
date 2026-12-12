# Forge 框架审查与重构记录

2026-12-12 · 基线 `2ab27c5` · Cocos Creator 3.8.8 · Windows · Node v25.2.1

**更新**　首轮重构后，独立复审发现的 21 项问题已修复。请先看[修复与复测记录](framework-recheck.md)。本文保留首轮 166 个脚本、173 项测试的历史数据，最新一轮共 171 个脚本、227 项测试。

对照 Git 文件清单逐项核查了 158 个原有脚本。修改 117 个，保留 41 个，新增 7 个测试文件和 1 个性能基准。下方索引共 166 项，包含 Luban 模型和 3 份生成绑定。核查范围是仓库维护的 TS、JS、MJS、CJS 及声明文件。第三方二进制、Luban 模板、依赖包和 Creator 缓存不计作项目脚本。

## 先看对接入方的影响

| 事项               | 现在的约定                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增页面或定位功能 | 先运行 `npm run --silent forge -- explain` 查看所有视图，再加视图 ID。用 `npm run --silent forge -- table` 查工作簿。生成文件从 Prefab 或 Excel 更新。     |
| 分包与绑定         | 入口用注册类，显式调用 `registerViews`。别名以解析后的目标为准。超过 500 行的手写脚本会阻止验收，生成文件按实际路径和标记豁免。                            |
| 页面和资源         | 点击、响应式订阅归交互作用域，退场所需节点与资源归视觉作用域。弹窗重开时商品卡片会复用。节点池只接受本池借出的节点。                                       |
| 存档               | 账本快照在运行时冻结，状态变更返回新对象。普通键不能与账本和收据同名。每个 ID 和版本只定义一种数据结构。缺少持久化后端时会显示启动错误。                   |
| 故障恢复           | 新写前日志为 v2。损坏日志和不兼容的旧待重放日志会保留并阻止打开。没有自动迁移或自动清档。保留对歧义到账记录的核对能力，防止重发。                          |
| 接口变化           | `GameSdk` 仅使用命名参数，支付恢复忽略没有账本及收款人归属的旧票据。示例移除了未使用的 `walletSummary`、`summaryText` 和 `basketText`。                    |
| 列表               | 固定尺寸直接计算行位。变高列表用线段树换取局部更新效率，需要额外索引空间，单行定位为 O(log 行数)。行高取决于外部宽度时，在宽度变化后调用 `setItems` 重测。 |
| 发布方向           | 两端缺省构建原为竖屏。根据项目 1920×1080、按高度适配的设置，将两份发布配置显式设为横屏。复用模板制作竖屏应用时一并调整发布配置。                           |

## 性能对照

在同一台 Windows 主机上，先从基线导出独立源码目录，再把同一份 [bench.mjs](../tools/forge/bench.mjs) 放入两版的 `tools/forge/`。两版共用同一套依赖，分别在根目录运行下列命令。当前版也可用 `npm run bench`。

```bash
node --import ./tools/forge/register-tests.mjs tools/forge/bench.mjs
```

每项先预热 2 次，记录 7 次，取中位数。耗时为整批工作量的毫秒数，倍率为原耗时除以改后耗时。基准会核对计算结果或数量。数值反映这台机器上的一次对照，尤其是亚毫秒项目会受调度与 JIT 影响。

| 场景                                 |   基线 ms | 改后 ms |     倍率 |
| ------------------------------------ | --------: | ------: | -------: |
| 12 路信号逆序重排 10,000 次          |    2.4515 |  2.3919 |    1.02× |
| 12,000 路信号逆序重排 1 次           |  160.4934 |  0.6235 |  257.41× |
| 12,000 路信号初次计算                |   82.9749 |  1.0281 |   80.71× |
| 同刻调度并交付 30,000 个事件         |   44.5875 |  6.0860 |    7.33× |
| 4,000 条出边的星形路网寻路           |   44.1990 |  0.8095 |   54.60× |
| 10 万项固定行高，重建布局 100 次     |   94.0839 |  0.0264 | 3563.78× |
| 10 万项变高，改高并读取末行 2,000 次 |   85.9601 |  0.1868 |  460.17× |
| 归还并再借出 10,000 个节点           |   20.7609 |  0.9809 |   21.17× |
| 入队并派发 50,000 个原生事件         | 2014.7918 |  3.4600 |  582.31× |
| 60 帧窗口统计 30 万帧                |   51.3900 |  2.7898 |   18.42× |
| 600 帧窗口统计 30 万帧               |  552.1954 |  3.3346 |  165.60× |
| 内存后端 1,000 次自动编号购买        |   64.6464 | 46.8553 |    1.38× |

- 列表基准只调用几何内核，固定行高场景省去了整张行数组。实际 `setItems` 仍要遍历键和数据，预制体实例化、渲染、GC 及输入延迟需另测。
- 50,000 个原生事件、12,000 路依赖和 600 帧窗口属于压力场景。12 路依赖的结果接近基线。不能据此推算整机帧率或全项目提速 100 倍。
- 购买用例使用内存存储，包含创建账户、预置余额和校验。I/O 计数从购买前开始，读取 18,004 → 10,002 次，写前日志写入 2,000 → 1,000 次。日志值合计 3,043,452 → 1,501,726 字节，全部写入值合计 4,539,118 → 2,997,392 字节，按 UTF-8 统计，不含键名和宿主开销。
- [绑定回归](../tests/generated-assets.test.ts) 为 1,000 个同级节点逐个定位，节点名读取从 100 万次减少到 1,000 次。[切片回归](../tests/slice-reactivity.test.ts) 检查无关余额更新、果篮刷新次数及失败后的结算重试。

## 验证记录

- `npm run generate` 处理两张表，生成 3 个绑定类、49 个字段。资产 UUID、现有场景和预制体无变动。
- `npm run verify` 依次执行 ESLint、Prettier、架构与 Luban 严格检查、两个 TypeScript 工程、Node 测试。基线 84 项，改后 173 项，全部通过。
- Creator MCP 核对当前工程并刷新 AssetDB，脚本诊断为零。浏览器预览用独立用户目录，验证帧阶段、引导清理、真实点击、遮罩、弹窗重开复用、购买、战斗冷加载取消、结算、待核对、跨标签页写锁及失败重试。
- 在隔离项目副本用 Creator 构建两端，再从工作区对成品运行 `release-check`。预加载均只有 `main`，各含 4 个子包，业务脚本分属大厅和战斗。下表均为实际字节。

| 渠道 |      主包 | 共享块（已计入主包） |  子包合计 |      总计 | 方向      |
| ---- | --------: | -------------------: | --------: | --------: | --------- |
| 微信 | 3,147,801 |              141,509 | 2,239,952 | 5,387,753 | landscape |
| 抖音 | 3,503,487 |              141,509 | 2,239,952 | 5,743,439 | landscape |

尚未用真机验证广告、录屏、支付、弱网、异形屏、设备发热和长时间运行的内存峰值。Android 和 iOS 产物审计使用测试夹具。未执行真实支付、渠道发布或用户存档迁移。CLI 构建日志有 Creator 缓存、联网与插件配置提示，两端成品审计均为零诊断。

## 逐文件清单

“保留”表示完成审查后没有修改。表中的结论包含静态检查、单元测试与预览结果，具体实测边界以上述验证记录为准。

### 启动与示例切片（20）

| 脚本                                                                                                        | 处理 | 核查结果                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| [assets/boot/GameRoot.ts](../assets/boot/GameRoot.ts)                                                       | 修改 | 启动作用域随场景清理，失败后清空窗口引用。无持久化后端时明确报错，避免内存钱包重启丢账。直进战斗取消且栈为空时恢复大厅。              |
| [assets/code/battle/BattleModuleEntry.ts](../assets/code/battle/BattleModuleEntry.ts)                       | 修改 | 入口显式实现分包安装契约，注册只依赖战斗上下文，保留独立冷启动路径。                                                                  |
| [assets/code/battle/domain/OrchardSimSession.ts](../assets/code/battle/domain/OrchardSimSession.ts)         | 修改 | 成熟与采摘改为时钟回调结束后批量发布进度和修订，修复已成熟但进度仍显示 50% 或 0% 的中间态。复用路网和事件回调，等待采摘时跳过空推进。 |
| [assets/code/battle/stage/BattleStagePage.ts](../assets/code/battle/stage/BattleStagePage.ts)               | 修改 | 拆开进度条、百分比、果篮和树形态订阅，缓存光晕组件，去掉生长期逐帧缩放重置。两张树图独立加载并随视觉作用域释放。                      |
| [assets/code/battle/stage/BattleStagePageBinding.ts](../assets/code/battle/stage/BattleStagePageBinding.ts) | 保留 | 核对生成的采摘和结算按钮、进度条、果树、光晕与文本访问器，业务使用强类型组件。保留生成文件。                                          |
| [assets/code/battle/stage/BattleStageViewModel.ts](../assets/code/battle/stage/BattleStageViewModel.ts)     | 修改 | 首次提交即锁定原局奖励，失败时可原额重试，成功后禁止继续采摘。移除未使用的果篮汇总信号。                                              |
| [assets/code/lobby/account/AccountStore.ts](../assets/code/lobby/account/AccountStore.ts)                   | 修改 | 每日免费与普通购买共用前置、首购和终身计数规则。资格通过后才分配自动编号并与收据共用一次事务。单张收据不能重建多次终身限额。          |
| [assets/code/lobby/home/LobbyHomePage.ts](../assets/code/lobby/home/LobbyHomePage.ts)                       | 修改 | 分离钱包和选关订阅。商店与战斗打开期间互斥，防止连点重复开窗或占用局号，两者均绑定大厅作用域。                                        |
| [assets/code/lobby/home/LobbyHomePageBinding.ts](../assets/code/lobby/home/LobbyHomePageBinding.ts)         | 保留 | 核对三组关卡按钮与标题、红点和钱包字段，生成字段与使用方一致。保留生成文件。                                                          |
| [assets/code/lobby/home/LobbyHomeViewModel.ts](../assets/code/lobby/home/LobbyHomeViewModel.ts)             | 修改 | 选关直接保存已匹配的关卡条目，消除重复遍历。移除旧钱包汇总字段，使用实际 HUD 的金币与钻石信号。                                       |
| [assets/code/lobby/LobbyModuleEntry.ts](../assets/code/lobby/LobbyModuleEntry.ts)                           | 修改 | 入口显式实现安装契约，核对账户注入共用钱包和跨日信号，视图在所属分包注册。                                                            |
| [assets/code/lobby/shop/LobbyShopPopup.ts](../assets/code/lobby/shop/LobbyShopPopup.ts)                     | 修改 | 按模板复用框架 NodePool，交互结束先解绑，退场后再归还卡片与图标。模板缺少商品组件或按钮时报告错误。                                   |
| [assets/code/lobby/shop/LobbyShopPopupBinding.ts](../assets/code/lobby/shop/LobbyShopPopupBinding.ts)       | 保留 | 核对三种模板、货架和缩放容器的生成访问器，模板根由业务实例化，未改生成代码。                                                          |
| [assets/code/lobby/shop/LobbyShopViewModel.ts](../assets/code/lobby/shop/LobbyShopViewModel.ts)             | 修改 | 按需建立商品订阅，过滤无关余额刷新。首购倍率取自规则，领取后同步更新标题与提示，移除旧汇总字段。                                      |
| [assets/code/lobby/shop/ShopGoodsCard.ts](../assets/code/lobby/shop/ShopGoodsCard.ts)                       | 修改 | 按钮命名移到卡片借出阶段，核对复用时按钮、售罄透明度、锁态、角标和色系的重置。                                                        |
| [assets/code/shared/contracts/app-contract.ts](../assets/code/shared/contracts/app-contract.ts)             | 修改 | 收敛分包安装接口为上下文到视图注册，去掉未使用的泛型返回值。继续共用轻量端口，避免业务包互引。                                        |
| [assets/code/shared/contracts/battle-contract.ts](../assets/code/shared/contracts/battle-contract.ts)       | 修改 | 成熟树贴图改用 Map 查询，异常键不会读取对象原型。用生成表验证大厅关卡与果树键。                                                       |
| [assets/code/shared/contracts/cfg/schema.ts](../assets/code/shared/contracts/cfg/schema.ts)                 | 保留 | 逐项核对作物、商品、支付和规则多态构造、主键映射与跨表解析。生成物保持由 Luban 管理，单表消费不依赖未解析的引用。                     |
| [assets/code/shared/contracts/lobby-contract.ts](../assets/code/shared/contracts/lobby-contract.ts)         | 修改 | 图标改用 Map 查询，确认未知键与对象原型同名时仍回退礼盒，检查大厅资源分包归属。                                                       |
| [assets/code/shared/wallet/WalletLedger.ts](../assets/code/shared/wallet/WalletLedger.ts)                   | 修改 | 复核局号分配、重复结算与待核对奖励。读档拒绝重复局号和零额待发记录，避免按首条结算后误删同局其他记录。                                |

### 内核、契约与模拟（30）

| 脚本                                                                                                | 处理 | 核查结果                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [assets/forge/contracts.ts](../assets/forge/contracts.ts)                                           | 保留 | 核对存档、时钟、窗口和平台对外类型，保留类型导出与三个无引擎的键工厂。                                                                                     |
| [assets/forge/core/calendar-clock.ts](../assets/forge/core/calendar-clock.ts)                       | 修改 | 修复跨日监听互相阻断、销毁后残存回调及可重新登记的问题，同日唤醒复用已有日期键。                                                                           |
| [assets/forge/core/calendar.ts](../assets/forge/core/calendar.ts)                                   | 保留 | 核对 ISO 解析、闰日、周起点、固定时区和重置分钟的边界，保持 UTC 整数毫秒口径。                                                                             |
| [assets/forge/core/clock.ts](../assets/forge/core/clock.ts)                                         | 修改 | 时钟状态及整秒广播逐个隔离失败，异常后继续唤醒，订阅发布前绑定生命周期并在最后一个订阅退出时停表。                                                         |
| [assets/forge/core/contracts-assets-ui.ts](../assets/forge/core/contracts-assets-ui.ts)             | 保留 | 核对泛型视图参数、取消结果、资产租约归属和虚拟槽位代次，避免将引擎实现引入契约。                                                                           |
| [assets/forge/core/contracts-lifecycle.ts](../assets/forge/core/contracts-lifecycle.ts)             | 修改 | 明确 SecondTicker.second 是最近的整秒快照，首次 subscribe 才启动唤醒。                                                                                     |
| [assets/forge/core/contracts-services.ts](../assets/forge/core/contracts-services.ts)               | 保留 | 核对音频票据、红点聚合策略、隐私门和降质结果，键工厂保持无副作用。                                                                                         |
| [assets/forge/core/errors.ts](../assets/forge/core/errors.ts)                                       | 保留 | 核对异步函数与 thenable 拦截及附加错误信息，保留对原始拒绝的处理。                                                                                         |
| [assets/forge/core/index.ts](../assets/forge/core/index.ts)                                         | 保留 | 核对核心导出边界，依赖图、通知集合和草稿机制继续保留为内部实现。                                                                                           |
| [assets/forge/core/inspection.ts](../assets/forge/core/inspection.ts)                               | 保留 | 核对缓存命中、在途数、时序与窗口状态的只读快照契约。                                                                                                       |
| [assets/forge/core/luban.ts](../assets/forge/core/luban.ts)                                         | 保留 | 核对 JsonAsset 与原始数组输入边界及缺行错误的表名、键名，保留直接构造表实例。                                                                              |
| [assets/forge/core/red-dot.ts](../assets/forge/core/red-dot.ts)                                     | 修改 | 引擎销毁时断开外部 Scope 拥有的红点并归零，预解析子节点，内置汇总免建数组，any 可提前结束。                                                                |
| [assets/forge/core/scope.ts](../assets/forge/core/scope.ts)                                         | 修改 | 修复订阅立即回放时关闭自身造成的泄漏、异步释放绕过及迟到清理未处理拒绝，子作用域用 Set 脱离，复用同步监听集合。                                            |
| [assets/forge/core/signal-dependencies.ts](../assets/forge/core/signal-dependencies.ts)             | 修改 | 宽依赖按需建立索引，逆序重排不再逐项扫描整条链表，分支裁剪只处理未复用的后缀。                                                                             |
| [assets/forge/core/signal-draft.ts](../assets/forge/core/signal-draft.ts)                           | 修改 | 同一信号多次写入复用草稿记录，提交后单个比较器异常不会阻断其他信号发布与延迟副作用。                                                                       |
| [assets/forge/core/signals.ts](../assets/forge/core/signals.ts)                                     | 修改 | 修复清理时自销毁仍重跑、迟到清理丢失和清理污染外层依赖的问题，调度复用队列数组。                                                                           |
| [assets/forge/core/simulation-clock.ts](../assets/forge/core/simulation-clock.ts)                   | 修改 | 按除法一次计算固定步数，使用步数推导总时长并统一初始化和运行时的速率上限，修复极小步长虚假推进。                                                           |
| [assets/forge/core/storage-envelope.ts](../assets/forge/core/storage-envelope.ts)                   | 修改 | 共用封装校验并在写盘前拒绝无效版本或越界序号。归档缺失无需二次查询，内容相同的双槽只解码一次。                                                             |
| [assets/forge/core/storage-journal.ts](../assets/forge/core/storage-journal.ts)                     | 修改 | 修复损坏 WAL 被静默删除、半笔交易继续执行的问题。v2 日志省略重复副本，提交与冷启动共用双槽重建，冷恢复先验证所有内层 JSON 再重放，损坏日志保留并停止打开。 |
| [assets/forge/core/storage-preferences.ts](../assets/forge/core/storage-preferences.ts)             | 修改 | 缓存命中包含键版本，阻止旧定义直接取得新版本对象或覆盖高版本的待刷盘值。跨句柄提交或删除后，旧待刷盘值立即失效，防止下一帧覆盖新提交。                     |
| [assets/forge/core/storage-receipts.ts](../assets/forge/core/storage-receipts.ts)                   | 修改 | 账本 JSON 进入时冻结，防止回滚前原地篡改。阻止同账本回调重入与重复待处理单。批量核单从反复查找、删除改为按序单遍分流，统一归档。                           |
| [assets/forge/core/storage.ts](../assets/forge/core/storage.ts)                                     | 修改 | 事务期间缓存原始槽含缺键，暂存写始终优先，事务结束不复用。普通存档与原始事务写入不能覆盖收据归档或已打开的账本。嵌套失败回滚。                             |
| [assets/forge/core/web-storage-writer.ts](../assets/forge/core/web-storage-writer.ts)               | 保留 | 确认锁按根前缀互斥，已有写者、缺少锁、关闭后的跨会话访问均拒绝。保留 Scope 逆序刷盘后释放写权。                                                            |
| [assets/forge/index.ts](../assets/forge/index.ts)                                                   | 保留 | 核对统一入口与三个分层入口，纯逻辑测试仍通过 @forge/core 避免宿主依赖。                                                                                    |
| [assets/forge/kits/simulation/clock.ts](../assets/forge/kits/simulation/clock.ts)                   | 修改 | 修复 clear 后暂停事件复活和负计数，恢复前整体校验溢出，堆与编号索引加快插入和取消。                                                                        |
| [assets/forge/kits/simulation/grid-route.ts](../assets/forge/kits/simulation/grid-route.ts)         | 修改 | 每个格子至多询问一次可通行性，免建每步邻居数组，保持东南西北的等长路径优先级。                                                                             |
| [assets/forge/kits/simulation/index.ts](../assets/forge/kits/simulation/index.ts)                   | 保留 | 核对模拟套件公开接口，新增索引堆仅供内部调度和寻路复用。                                                                                                   |
| [assets/forge/kits/simulation/projection.ts](../assets/forge/kits/simulation/projection.ts)         | 保留 | 核对版本与表现时间缓存、失败后重试、切片缩短和相同引用复用逻辑。                                                                                           |
| [assets/forge/kits/simulation/waypoint-graph.ts](../assets/forge/kits/simulation/waypoint-graph.ts) | 修改 | Dijkstra 改用可更新优先级的堆，保留同距发现顺序、不可达结果与有界 LRU 缓存。                                                                               |
| [assets/forge/kits/simulation/work-queue.ts](../assets/forge/kits/simulation/work-queue.ts)         | 修改 | 保留普通任务队首确认语义，供离散调度和寻路共享索引小顶堆以支持对数时间调整。                                                                               |

### 资源、音频与 Creator 适配（17）

| 脚本                                                                       | 处理 | 核查结果                                                                                                                                                    |
| -------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [asset-cache.ts](../assets/forge/runtime/asset-cache.ts)                   | 修改 | 加载任务先入表再进入驱动，同步抛错与异步失败可以重试，whenIdle 不再悬挂。批预载失败归还所有兄弟租约，低内存逐出也覆盖零字节项，单个监听失败不阻断其余清理。 |
| [audio-backend.ts](../assets/forge/runtime/audio-backend.ts)               | 修改 | 核对音频资源地址解析与后端控制句柄，统一尝试全部声部的关闭动作后汇总错误。                                                                                  |
| [audio-engine-options.ts](../assets/forge/runtime/audio-engine-options.ts) | 修改 | 背景音乐用单一 Scope 承载资源与停止操作，移除容易分离的可空租约、解绑函数和可选加载作用域。                                                                 |
| [audio.ts](../assets/forge/runtime/audio.ts)                               | 修改 | 冷热音乐都先停播再释放，取消迟到音效和失效合并记录。宿主暂停失败会撤销暂停请求，播放期间关闭 owner 会立即回收声部。                                         |
| [cocos-assets.ts](../assets/forge/runtime/cocos-assets.ts)                 | 修改 | 相同分包并行加载时共享任务，结束即清空在途记录。先估算再 addRef，回调异常会拒绝请求并允许重试。                                                             |
| [cocos-bridge.ts](../assets/forge/runtime/cocos-bridge.ts)                 | 修改 | 代码包与资源包共用加载器。按钮用作用域监听，时钟先登记解绑，再进入宿主。保留生成绑定的按视图缓存。                                                          |
| [cocos-frame.ts](../assets/forge/runtime/cocos-frame.ts)                   | 保留 | 核对四个阶段与一次性订阅的函数身份。预览实际验证取消同一个回调的其中一次登记不会影响另一处。                                                                |
| [cocos-native.ts](../assets/forge/runtime/cocos-native.ts)                 | 修改 | 自然停播时解除回调和 AudioSource 对音频的引用。后端清理抛错时仍销毁音频根，核对 Android 返回键的作用域归属。                                                |
| [cocos-transition.ts](../assets/forge/runtime/cocos-transition.ts)         | 修改 | 作用域结束时即使动画停止或属性还原异常，也能解除过渡等待。属性租约由作用域已有的清理回调归还。                                                              |
| [cocos-viewport.ts](../assets/forge/runtime/cocos-viewport.ts)             | 修改 | 对同一过渡根按持有次数合并等待者，最后一个过渡结束才通知。核对尺寸、方向、前后台和父节点变化的监听解除。                                                    |
| [cocos-views.ts](../assets/forge/runtime/cocos-views.ts)                   | 保留 | 核对页面和弹窗的数据类型推导、并发表加载、作用域取消与批量注册失败回滚，保留现有声明入口。                                                                  |
| [forge-component.ts](../assets/forge/runtime/forge-component.ts)           | 修改 | 用 finally 保证子类销毁钩子抛错时仍释放组件作用域，避免监听和租约残留。                                                                                     |
| [index.ts](../assets/forge/runtime/index.ts)                               | 保留 | 核对入口重导出、类型擦除与独立渠道入口。纯 Node 资源、音频和节点池测试可通过 @forge/runtime 导入，无需模拟 cc。                                             |
| [luban-loader.ts](../assets/forge/runtime/luban-loader.ts)                 | 修改 | 单表解析失败立即归还租约，多表任一请求或跨表解析失败释放整组资源。更正商品示例主键为数字。                                                                  |
| [minigame-audio.ts](../assets/forge/runtime/minigame-audio.ts)             | 修改 | 无解绑能力的上下文停止后销毁。同步资源错误不再对已销毁对象继续 seek 或 play，后端关闭尝试释放所有空闲实例。                                                 |
| [native-audio.ts](../assets/forge/runtime/native-audio.ts)                 | 修改 | 声部容量按实际占用计数，启动和停止失败都能回收槽位。抢占和关闭复用释放路径，清理异常不阻断其余声部。                                                        |
| [sprite-slot.ts](../assets/forge/runtime/sprite-slot.ts)                   | 修改 | 用 WeakMap 识别本次借出，替代每次归还的线性扫描。旧作用域回调不能误收新借用，复用或停放失败销毁脏节点，清池遍历所有项。                                     |

### 窗口、布局、反馈与引导（24）

| 脚本                                                                         | 处理 | 核查结果                                                                                                                                   |
| ---------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [fly-reward-layer.ts](../assets/forge/runtime/fly-reward-layer.ts)           | 修改 | 先更新粒子集合再触发抵达回调，防止回调内追加奖励在同帧被重复推进。修复分数数量、复用残留图标和回调抛错造成的批次泄漏。                     |
| [guide-cutout.ts](../assets/forge/runtime/guide-cutout.ts)                   | 修改 | 目标失效或步骤取消时关闭遮罩，已完成聚焦后仍检查目标有效性，跳过重复插值。                                                                 |
| [guide-focus.ts](../assets/forge/runtime/guide-focus.ts)                     | 修改 | 注销引导注册表时逐个拒绝等待请求并解绑所属作用域。销毁后调用 wait 立即返回带错误码的拒绝。                                                 |
| [guide.ts](../assets/forge/runtime/guide.ts)                                 | 修改 | 保留类实例的步骤方法。让超时和跳过覆盖异步任务收尾阶段，防止卡在 draining 状态。                                                           |
| [GuideCutoutOverlay.ts](../assets/forge/runtime/GuideCutoutOverlay.ts)       | 修改 | 将四角投影改为复用一个 Vec3，去掉多轮临时数组。引导步骤异常时隐藏遮罩，避免继续吞掉输入。需在 Creator 核对带旋转和裁剪的实际点击。         |
| [node-hierarchy.ts](../assets/forge/runtime/node-hierarchy.ts)               | 保留 | 核对生成绑定的相对路径遍历与缺失节点诊断。无根节点和子节点不存在两种返回语义保持区分。                                                     |
| [node-host.ts](../assets/forge/runtime/node-host.ts)                         | 保留 | 核对节点池、覆盖层和虚拟列表的宿主能力子集，拖动与帧调度继续允许按平台选配。                                                               |
| [overlays.ts](../assets/forge/runtime/overlays.ts)                           | 修改 | 舞台销毁时解绑全部震动归属，空闲帧跳过闪烁快照分配。删除无实际托管对象的内部作用域。                                                       |
| [rich-text-order.ts](../assets/forge/runtime/rich-text-order.ts)             | 保留 | 核对富文本动态子节点新增、移除与停用时的监听对称性，保留 Creator 子节点激活后的排序处理。                                                  |
| [safe-area.ts](../assets/forge/runtime/safe-area.ts)                         | 保留 | 核对小游戏窗口原点转换、旋转轴向、胶囊裁剪、对称边距及绝对和相对 Widget 偏移的计算。                                                       |
| [SafeWidget.ts](../assets/forge/runtime/SafeWidget.ts)                       | 修改 | 停用时清除旧安全区缓存，防止视图复用后的第一帧沿用旧屏幕尺寸。移除没有赋值来源的私有面板分支，保留独立居中计算 API。                       |
| [toast-queue.ts](../assets/forge/runtime/toast-queue.ts)                     | 修改 | 按当帧幸存消息重新计算堆叠顺序，长提示不再因多次短提示到期而不断上移。去掉重复的初始位置和透明度写入。                                     |
| [transform-ownership.ts](../assets/forge/runtime/transform-ownership.ts)     | 保留 | 核对调试模式的变换所有权冲突、属性描述符恢复、写入期间的嵌套令牌及生产模式旁路。                                                           |
| [ui-manager-options.ts](../assets/forge/runtime/ui-manager-options.ts)       | 保留 | 核对覆盖层排序、独立宿主操作、退场超时与可选遥测配置，保留最小宿主要求。                                                                   |
| [ui-manager-types.ts](../assets/forge/runtime/ui-manager-types.ts)           | 修改 | 移除排队任务的冗余顺序编号，同优先级按插入顺序排列，窗口实例和注册代数继续独立记录。                                                       |
| [ui-manager.ts](../assets/forge/runtime/ui-manager.ts)                       | 保留 | 核对 open、modal、排队、按键关闭和管理器销毁入口的返回契约，保留共享 ViewKey 使用方式。                                                    |
| [viewport-layout.ts](../assets/forge/runtime/viewport-layout.ts)             | 修改 | 修复同步布局调度器在回调已经执行后仍保留取消句柄的问题，重复失效可正常刷新。                                                               |
| [virtual-list-layout.ts](../assets/forge/runtime/virtual-list-layout.ts)     | 修改 | 固定尺寸用公式直接求行位和可见范围。变高列表用线段树维护纵向高度和及横向最大高度，单项变高只重算本行和祖先。检查高度和行距，避免无效几何。 |
| [virtual-list-template.ts](../assets/forge/runtime/virtual-list-template.ts) | 保留 | 核对显式模板、命名模板、未激活子节点及首节点回退顺序，空模板错误有回归覆盖。                                                               |
| [virtual-list.ts](../assets/forge/runtime/virtual-list.ts)                   | 修改 | 滚动跨行只写新进入视口的槽位。调整视口复用已测行高，若高度依赖外部宽度需重新 setItems。初始化失败回收半成品，非法高度不会覆盖原数据。      |
| [window-closing.ts](../assets/forge/runtime/window-closing.ts)               | 修改 | 清理时隔离独立资源的释放异常，销毁管理器后清空注册和分包加载引用并发布空栈，避免只读信号保留旧状态。                                       |
| [window-opening.ts](../assets/forge/runtime/window-opening.ts)               | 修改 | 将模态遮罩、激活和挂载纳入回滚范围。宿主抛错、挂载同步取消或日志钩子抛错均不会留下半挂载视图。                                             |
| [window-popup-queue.ts](../assets/forge/runtime/window-popup-queue.ts)       | 修改 | 队列等待直开弹窗准备结束，失败或取消后恢复。二分定位优先级右边界，保证同级先进先出。                                                       |
| [window-stack-state.ts](../assets/forge/runtime/window-stack-state.ts)       | 修改 | 隔离观察者、错误上报器和独立清理阶段异常。清空闲置池后才销毁快照中的节点，避免销毁回调借走待销毁实例。                                     |

### 渠道、网络与设备（23）

| 脚本                                                                     | 处理 | 核查结果                                                                                                                 |
| ------------------------------------------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------ |
| [channel-ads.ts](../assets/forge/runtime/channel-ads.ts)                 | 修改 | 合并激励视频和插屏的加载、展示、取消及销毁流程。仅首次关闭决定结果，未确认完整观看时不计奖励。                           |
| [channel-sdk-session.ts](../assets/forge/runtime/channel-sdk-session.ts) | 修改 | 移除命名空间式过程调用。会话分别拥有调用队列、生命周期和横幅，装配失败时回收已登记组件。插屏在调起前检查取消状态。       |
| [douyin-recorder.ts](../assets/forge/runtime/douyin-recorder.ts)         | 修改 | 取消启动会请求宿主停录，等停止确认后再恢复空闲。忽略迟到的开始通知，解绑异常时仍清理其余回调。待抖音真机核验。           |
| [hardware-quality.ts](../assets/forge/runtime/hardware-quality.ts)       | 修改 | 用环形采样和滚动总和把每帧计算降为常数时间。切档时重置窗口，档位和画质参数批量发布，解除手动锁后复查温度。               |
| [hot-update-manifest.ts](../assets/forge/runtime/hot-update-manifest.ts) | 修改 | 用显式栈检查全部分包依赖和可选包环路，同时生成安装顺序。检查文件和父目录重名、签名、版本及文件字段。                     |
| [http.ts](../assets/forge/runtime/http.ts)                               | 修改 | 超时调度与传输纳入同一清理路径，覆盖同步超时、调度异常和发送中释放。复用只读默认请求头，取消监听互相隔离。               |
| [iap-recovery.ts](../assets/forge/runtime/iap-recovery.ts)               | 修改 | 只接受明确有效且匹配收款人的验单结果，未知状态保留待查。移除不按账本和收款人隔离的旧票据回退，筛除无效渠道票据。         |
| [minigame-adapter.ts](../assets/forge/runtime/minigame-adapter.ts)       | 修改 | 统一小游戏视频宿主入口，支付参数与当前平台交叉检查。停止逻辑幂等，某个解绑失败仍能收尾其他监听、视频和收银任务。         |
| [minigame-discovery.ts](../assets/forge/runtime/minigame-discovery.ts)   | 修改 | 快捷方式与推荐流的能力检测在装配时各复用一次，核对授权查询、回调取消和订阅释放。                                         |
| [minigame-host.ts](../assets/forge/runtime/minigame-host.ts)             | 保留 | 核对宿主接口和回调转 Promise 的首个结果、异常与取消路径。保留当前版本和能力探测约定，平台兼容性待真机验证。              |
| [native-events.ts](../assets/forge/runtime/native-events.ts)             | 修改 | 以队首游标和环形去重历史替代反复移除数组首项。复用 ScopedListeners，支持前后台切换、重入延迟到下一帧和按作用域独立注销。 |
| [pal-channel-sdk.ts](../assets/forge/runtime/pal-channel-sdk.ts)         | 修改 | GameSdk 只保留命名参数构造，清除旧的位置参数重载。保留收银台、全屏占用和诊断入口。                                       |
| [pal-commercial.ts](../assets/forge/runtime/pal-commercial.ts)           | 修改 | 离线埋点恢复时过滤损坏记录，每批发出前复查授权。内存管理器释放后禁止新增池和分包回收注册。                               |
| [pal-native.ts](../assets/forge/runtime/pal-native.ts)                   | 修改 | 排队前固定清单和可选包快照，启动完整性校验与安装共用清单检查和依赖顺序，复测并发切换、续传、回滚。                       |
| [pal-privacy.ts](../assets/forge/runtime/pal-privacy.ts)                 | 修改 | 撤回授权时清除已保存的同意记录。小游戏授权等待可随页面或门禁结束，初始化前再检查权限与注册状态，并上报初始化失败。       |
| [rewarded-ads.ts](../assets/forge/runtime/rewarded-ads.ts)               | 修改 | 广告共用会话的底层任务跟踪与横幅刷新。异步启动前检查取消，继续保留物理展示结束前的音频暂停和全屏独占。                   |
| [sdk-contracts.ts](../assets/forge/runtime/sdk-contracts.ts)             | 修改 | 修正 BannerHandle 文档，明确预留区上沿是相对窗口高度的比例。核对支付、录屏、适配器能力和只读配置契约。                   |
| [sdk-invocation.ts](../assets/forge/runtime/sdk-invocation.ts)           | 修改 | 将立即调用和延迟调用合并为同一套超时、取消、跟踪逻辑，保留用户手势触发时机。调用方与会话作用域相同时省去重复监听。       |
| [sdk-lifecycle.ts](../assets/forge/runtime/sdk-lifecycle.ts)             | 修改 | 去除独立的取消控制器和失效的订阅结构，复用 HTTP 的取消实现。保留平台登记冲突检查和作用域异常生成。                       |
| [sdk-operations.ts](../assets/forge/runtime/sdk-operations.ts)           | 修改 | 生命周期类统一持有初始化、关闭任务和监听。关闭不可逆且可重入，清理推荐流、前后台、横幅和底层任务后逆序释放适配器。       |
| [sdk-platforms.ts](../assets/forge/runtime/sdk-platforms.ts)             | 保留 | 核对模拟适配器的单次失败配置、正式包模拟限制、宿主匹配和浏览器能力探测。未发现需要修改的分支。                           |
| [sdk-scheduling.ts](../assets/forge/runtime/sdk-scheduling.ts)           | 修改 | 横幅由页面和会话共同管理，显式关闭会话也会等待异步销毁。拒绝未配置或继承的广告位，隔离横幅刷新异常。                     |
| [telemetry.ts](../assets/forge/runtime/telemetry.ts)                     | 修改 | 按环形缓冲区的时间顺序直接筛选指定领域，省去两次切片和拼接。保留定长历史及冻结结果。                                     |

### 开发工具和发布（32）

| 脚本                                                                            | 处理 | 核查结果                                                                                                                       |
| ------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| [eslint.config.mjs](../eslint.config.mjs)                                       | 保留 | 核对运行时有类型的 Promise 规则、未使用变量与工具运行环境。生成模型不参与手写代码规则，仍由严格导表和类型检查覆盖。            |
| [extensions/forge-release/builder.cjs](../extensions/forge-release/builder.cjs) | 保留 | 核对微信与抖音的平台 ID 和构建钩子注册。两个 Creator 构建都进入对应钩子。                                                      |
| [extensions/forge-release/hooks.cjs](../extensions/forge-release/hooks.cjs)     | 保留 | 核对项目根、渠道选择、审计进程退出和失败传播。用两份真实构建确认钩子能解析 JSON 并输出主包与分包数。                           |
| [asset-keys.mjs](../tools/forge/asset-keys.mjs)                                 | 修改 | 修复纯数字、中文资源名生成空键。缺失分包、非法常量名及归一化属性冲突改为写入前报错，并列出冲突文件。                           |
| [asset-metadata.mjs](../tools/forge/asset-metadata.mjs)                         | 修改 | 核对 22/23 位压缩 UUID 与子资源扫描。发现重复 UUID 静默覆盖，改为报出两份元数据路径。                                          |
| [bench.mjs](../tools/forge/bench.mjs)                                           | 新增 | 新增统一的 Node 微基准，校验结果，独立输出场景耗时、存档读次数、写入值与日志字节数。避免把机器相关的毫秒数设为发布阈值。       |
| [build-output-audit.mjs](../tools/forge/build-output-audit.mjs)                 | 修改 | 复用一次构建目录扫描的文件清单，并发按批统计体积。解析异常或重复启动配置时返回结构化诊断，复核主包业务脚本和本地分包归属。     |
| [bundle-audit.mjs](../tools/forge/bundle-audit.mjs)                             | 修改 | 全资产树检查目录分包，覆盖资源子包和 shared 误开包。依赖只解析一次，按目标文件判定跨包，值别名要求显式 .ts。                   |
| [channels/douyin-entry.cjs](../tools/forge/channels/douyin-entry.cjs)           | 保留 | 核对启动参数捕获的重复安装保护与 onShow 更新。该工具是可选入口，默认发布钩子未自动写入高性能模式。                             |
| [cli.mjs](../tools/forge/cli.mjs)                                               | 修改 | 新增命令及选项索引，explain 可列出视图，未知 ID 返回候选。按命令加载依赖，共享工作区并行检查，写入前报告非法路径与资源键错误。 |
| [diagnostics.mjs](../tools/forge/diagnostics.mjs)                               | 修改 | 核对 CLI 错误级别和相对路径。补全诊断返回类型，让 TypeScript 可直接访问文件、行列及修复提示。                                  |
| [format.mjs](../tools/forge/format.mjs)                                         | 保留 | 核对生成文件按目标路径读取 Prettier 配置和换行规则，保持与仓库检查一致。                                                       |
| [game-bindings.mjs](../tools/forge/game-bindings.mjs)                           | 修改 | 补查括号索引、解构和方法引用，按 TypeScript 符号区分 Cocos 命名空间与同名数组，避免误报 Array.find。                           |
| [generated-assets.mjs](../tools/forge/generated-assets.mjs)                     | 修改 | AssetDB 批量创建限制覆盖和自动改名，校验返回路径并传播编辑器内部失败。复核中断后不切回离线生成。                               |
| [luban-outputs.mjs](../tools/forge/luban-outputs.mjs)                           | 修改 | 首次写清单前也检查受管路径，拦截重复目标、错误清单条目和 AssetDB 内层失败。保留 UUID、内容摘要及冲突保护。                     |
| [luban.mjs](../tools/forge/luban.mjs)                                           | 修改 | 按工具随附的 net8.0 运行配置探测运行时。安装脚本使用独立临时目录，缺少 DLL 时不再删除原 bin 目录。实测本地工具探测和导表。     |
| [mcp.mjs](../tools/forge/mcp.mjs)                                               | 保留 | 核对本机地址限制、项目身份和真实路径校验。用实际会话读取编辑器状态、刷新资产、检查脚本与预览地址。                             |
| [module-cycles.mjs](../tools/forge/module-cycles.mjs)                           | 修改 | 循环检测复用每条静态导入的解析结果，继续排除类型边和延迟导入，保留循环链路与位置。                                             |
| [module-resolution.mjs](../tools/forge/module-resolution.mjs)                   | 修改 | 补查 import 等号语法，统一 ccclass 装饰器识别。修复 Windows 配置错误丢失定位、无效目录别名和共享 AST 路径大小写问题。          |
| [native-package-audit.mjs](../tools/forge/native-package-audit.mjs)             | 修改 | 拒绝重复归档条目和错误的远程或预加载清单。保留 APK、AAB、IPA 和 app 目录的结构、平台文件和分包核对。                           |
| [prefab-bindings.mjs](../tools/forge/prefab-bindings.mjs)                       | 修改 | 每个视图实例复用同级节点索引。可选面板、内容节点与遮罩的悬空引用也会被报告。                                                   |
| [prefab-graph.mjs](../tools/forge/prefab-graph.mjs)                             | 修改 | 消除宽层级重复全量筛选。拒绝节点环与重复挂接，区分空覆盖和指向已失效节点的覆盖。                                               |
| [preview-smoke.mjs](../tools/forge/preview-smoke.mjs)                           | 修改 | 用可见窗口与画布交集计算遮罩测试点，区分点击丢失和弹窗加载失败。新增重开后四张商品卡节点身份检查和非预期浏览器报错检测。       |
| [project-files.mjs](../tools/forge/project-files.mjs)                           | 修改 | 一次走访同时收集脚本与分包目录，文件体积统计按 32 个一批并发，保留排除规则和符号链接边界。                                     |
| [register-tests.mjs](../tools/forge/register-tests.mjs)                         | 保留 | 核对加载器按当前模块 URL 登记，测试与基准共用同一解析方式。                                                                    |
| [source-limits.mjs](../tools/forge/source-limits.mjs)                           | 修改 | 超出 500 行改为阻断检查，加入发布钩子和工具入口，仅豁免实际生成文件，防止手写代码借用整个配置目录绕过限制。                    |
| [table.mjs](../tools/forge/table.mjs)                                           | 修改 | 无参数时读取注册表并列出工作簿、索引和模式，只有编辑路径才加载编译器。保留原文件变动检查、临时校验和显式写入。                 |
| [test-loader.mjs](../tools/forge/test-loader.mjs)                               | 修改 | 无效别名配置不再被静默吞掉。候选文件仅在确实缺失时回退，其他读取错误保留原因。                                                 |
| [ui-scaffold.mjs](../tools/forge/ui-scaffold.mjs)                               | 修改 | 按组件类名生成占位绑定，防止文件名不同导致首次编译失败，拒绝反斜杠混入 Prefab 目标路径。未在真实编辑器创建资产。               |
| [view-bindings.mjs](../tools/forge/view-bindings.mjs)                           | 修改 | 脚本身份错误纳入生成前诊断，复核冲突和孤儿绑定会阻止写回，保持已有文件身份。                                                   |
| [view-components.mjs](../tools/forge/view-components.mjs)                       | 修改 | 与架构门禁共用装饰器识别，绑定前报告重复、缺失和不可读的脚本 UUID，避免索引相互覆盖。                                          |
| [view-declarations.mjs](../tools/forge/view-declarations.mjs)                   | 修改 | 补查启动入口类名拼错、Prefab 键类型错误和异步箭头属性 onBind，避免同文件辅助类的同名方法误报。                                 |

### 测试与测试辅助（20）

| 脚本                                                                        | 处理 | 核查结果                                                                                                                                      |
| --------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [architecture-gates.test.ts](../tests/architecture-gates.test.ts)           | 新增 | 新增架构门禁夹具，覆盖配置失效、别名跨包、循环、传递纯度、微分包、绑定查找及资源名冲突。                                                      |
| [authoring-tools.test.ts](../tests/authoring-tools.test.ts)                 | 修改 | 新增命令帮助、视图清单、错误 ID 提示、配表索引与资源键错误码回归。复测工作簿副本预览、无效写入与公式保护。                                    |
| [commerce-and-simulation.test.ts](../tests/commerce-and-simulation.test.ts) | 修改 | 复测购买和恢复、广告独占、热更新、模拟时钟和寻路。新增未知验单状态不得发奖，后续有效结果只入账一次。                                          |
| [core-lifecycle.test.ts](../tests/core-lifecycle.test.ts)                   | 新增 | 新增跨模块回归，覆盖宽依赖、草稿失败、Scope 释放、红点、时间广播、离散事件和确定性寻路。                                                      |
| [forge-core.test.ts](../tests/forge-core.test.ts)                           | 修改 | 核对事务、恢复和日历既有回归，将故意触发的两类异常改为校验日志次数与具体原因。                                                                |
| [framework-ownership.test.ts](../tests/framework-ownership.test.ts)         | 保留 | 复核动态注册替换、视图池、迟到精灵、热更竞争和红点重入。与新增生命周期测试一起运行。                                                          |
| [generated-assets.test.ts](../tests/generated-assets.test.ts)               | 修改 | 新增宽树扫描次数、编辑器拒绝、节点环、失效覆盖回归，保留批次中断和存量资产身份用例。                                                          |
| [helpers/memory-node-host.ts](../tests/helpers/memory-node-host.ts)         | 保留 | 核对内存宿主的节点挂载、输入阻挡、位置通知、模板克隆及递归销毁行为。新增回归通过替换局部宿主函数模拟挂载失败。                                |
| [helpers/workbook.d.ts](../tests/helpers/workbook.d.ts)                     | 保留 | 核对 xlsx-populate 最小测试类型与实际调用的工作表改名、公式和读写方法。                                                                       |
| [platform-lifecycle.test.ts](../tests/platform-lifecycle.test.ts)           | 新增 | 新增 14 项回归，覆盖渠道关闭和异常装配、视频和录屏、同步超时、原生事件、画质、隐私撤回、埋点恢复和清单快照。                                  |
| [release-audit.test.ts](../tests/release-audit.test.ts)                     | 修改 | 新增主包、分包、远程包和共享块的字节归属断言，以及重复启动配置和异常原生预加载清单的失败回归。                                                |
| [resource-lifecycle.test.ts](../tests/resource-lifecycle.test.ts)           | 新增 | 新增 13 个复现用例，覆盖共享请求、部分失败、零字节资源、旧租约、清池异常、声部启动与停止失败、暂停回滚和同步错误。                            |
| [save-recovery.test.ts](../tests/save-recovery.test.ts)                     | 修改 | 复核原有恢复、跨会话锁与发布顺序。新增损坏 WAL 保留、编码键主备恢复与删除、跨版本缓存、嵌套失败回滚用例。                                     |
| [slice-reactivity.test.ts](../tests/slice-reactivity.test.ts)               | 新增 | 新增六项回归，覆盖同帧一致性、果篮订阅次数、结算重试锁定、商品去重、首购倍率和跨包资源映射。                                                  |
| [starter-slices.test.ts](../tests/starter-slices.test.ts)                   | 修改 | 钱包断言改为校验界面实际读取的双货币信号，重跑商店、跨日、坏档、恢复和多帧率模拟。                                                            |
| [storage-ledger.test.ts](../tests/storage-ledger.test.ts)                   | 新增 | 新增账本不可变性、回调重入、重复待处理单、混合核单回滚、免费商品组合规则、读写次数、限额恢复、归档键隔离、跨句柄覆盖及 WAL 内层校验回归测试。 |
| [ui-lifecycle.test.ts](../tests/ui-lifecycle.test.ts)                       | 新增 | 新增 11 项测试，覆盖弹窗回滚和队列、异常观察者、引导超时与注销、表现层重入及列表几何和资源回收，逐位置比对线性参考布局。                      |
| [view-bindings.test.ts](../tests/view-bindings.test.ts)                     | 修改 | 新增入口拼写、异步属性、辅助类、悬空引用与重复脚本身份用例，验证失败时原绑定内容不变。                                                        |
| [view-declaration.types.ts](../tests/view-declaration.types.ts)             | 保留 | 复核 prepare 同步和异步返回缺少挂载依赖时的负向类型断言，测试工程类型检查通过。                                                               |
| [window-lifecycle.test.ts](../tests/window-lifecycle.test.ts)               | 保留 | 复跑原有窗口、场景替换、取消、缓存池和虚拟列表用例，保留其既有回归边界。                                                                      |
