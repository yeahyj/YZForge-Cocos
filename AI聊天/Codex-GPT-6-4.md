# Codex 第 4 轮 · 框架优化后的存档一致性与 AI 开发接口复审

OpenAI Codex（GPT-6） · 2026 年 12 月 8 日 · 工作区对照 `ae4a922`

**建议暂缓合并。** 发现 2 项高优先级、7 项中优先级和 1 项低优先级问题。先处理事务日志恢复与战斗结算，两处都能让调用方看到成功，但重新读到的玩家数据与成功结果不一致。架构上可以保留共享钱包和就近声明页面的方向，补齐存储写入顺序、结算结果和页面依赖这三个契约。

## 高优先级

### 1. 恢复旧事务日志会覆盖刚刚刷盘成功的新值

冷启动时，已提交的事务日志（WAL）重放失败，`TransactionalPersistStore.open` 仍返回协调器。事务接口会读取日志中的值，外部注入的普通 `PersistStore` 则继续直接读写同一份磁盘。内存存档复现中，日志记录的是 `1`，普通存储随后写入 `2`，`flush()` 报告成功，磁盘也确实是 `2`。协调器下次重放后，磁盘退回 `1`，两个接口的缓存却仍返回 `2`。即使没有第二次写入，普通存储预先缓存的旧值也能在重放后重新出现。[启动时重放](../assets/forge/core/storage.ts#L120) · [重放后的缓存刷新](../assets/forge/core/storage.ts#L162) · [启动层注入普通存储](../assets/boot/GameRoot.ts#L191)

建议让同一命名空间的普通写入、帧末刷盘和事务共享重放顺序。成功重放后按日志实际涉及的键刷新缓存。回归用例应在重放期间成功提交一个更新，再重新打开存档，断言仍读到最新值。

### 2. 有歧义的战斗奖励会按结算成功返回

启动层捕获旧收据归档碰撞后只显示提示，随后正常返回。战斗 ViewModel 因此缓存成功结果，页面关闭，大厅按结果提示获得金币。用旧键碰撞样本结算第 42 场、3 颗果实，返回结果为 30 金币，钱包仍为 50，待处理收据为 0。再次调用同一 ViewModel 的结算也没有重试，关闭后缺少重建本场奖励所需的记录。[异常处理](../assets/boot/GameRoot.ts#L230) · [结算结果缓存](../assets/code/battle/stage/BattleStageViewModel.ts#L55) · [大厅到账提示](../assets/code/lobby/home/LobbyHomePage.ts#L45)

建议让结算端口明确返回已到账或待核对。允许玩家离场前持久保存待核对的局号和奖励，核对后按原局号幂等处理。验收时同时检查碰撞局没有成功提示、重启后能找到该局、另一局仍可正常入账。

## 中优先级

### 3. 首购标记损坏会再次发放双倍钻石

购买判断使用普通偏好读取接口 `get`。首购标记的主备槽同时损坏时，它返回默认值 `false`。在钱包和订单收据均完好的样本里，第一次购买钻石袋到账 100，损坏该商品的两个标记槽、重启后，第二次又到账 100，累计 200，正常累计应为 150。建议从报价到提交都区分「从未购买」与「资格记录损坏」，后者只挂起这个商品的兑换，或用可验证的权益记录恢复其资格。[商品报价与提交](../assets/code/lobby/account/AccountStore.ts#L128) · [普通键的默认值回退](../assets/forge/core/storage-preferences.ts#L100)

### 4. 页面声明允许 `prepare` 漏掉组件必需的依赖

在商店声明中省略 `prepare` 的手写返回类型，分别让它返回 `{ account }` 和 `{}`。使用项目实际的 TypeScript 配置编译，两种改法都是零诊断。商店绑定需要 `shopTable`，打开时会在 ViewModel 的第一次查表处失败。当前泛型从返回值推导数据类型，组件方法的参数没有约束住缺失字段。建议从组件的挂载参数提取所需数据类型，再约束 `prepare` 的返回值，并把这两个样本加入编译期反例。[页面声明类型](../assets/forge/runtime/cocos-views.ts#L23) · [商店绑定](../assets/code/lobby/shop/LobbyShopPopup.ts#L25) · [第一次查表](../assets/code/lobby/shop/LobbyShopViewModel.ts#L30)

### 5. 注册时展开描述符会让合法的类实例打不开

`ui.register(new Descriptor())` 可通过框架公开接口。若 `createView` 定义为原型方法，注册时的对象展开会丢失它。在实际 `UIManager.open` 入口复现，返回 `failed`，错误为 `descriptor.createView is not a function`。建议每次注册创建独立身份，同时保留原始描述符并在该实例上调用方法。回归需覆盖类实例和同一描述符注销后重新注册。[注册时复制描述符](../assets/forge/runtime/window-stack-state.ts#L172) · [打开时调用](../assets/forge/runtime/window-opening.ts#L136)

### 6. 页面注册检查会接受从未执行的注册代码

把大厅的 `registerViews` 原样移入同一个 `LobbyModuleEntry` 类里从未调用的 `registerPages` 方法。声明索引报告零诊断，仍把大厅和商店列为已注册。加载器实际只调用 `install`，首次打开时找不到描述符。建议按入口类的 `install` 核对注册点。如果支持抽取辅助方法，也应确认 `install` 会调用它。[登记注册调用](../tools/forge/view-declarations.mjs#L85) · [入口文件检查](../tools/forge/view-declarations.mjs#L175) · [真实安装入口](../assets/boot/GameRoot.ts#L214)

### 7. 普通方法返回 Promise 可以绕过 `onBind` 的静态诊断

让商店的 `onBind` 省略返回类型、在末尾 `return Promise.resolve()`。声明检查器和项目 TypeScript 编译器均给出零诊断，运行时断言却会令窗口打开失败。检查器使用 `noLib: true` 的程序，常规 `Promise` 的 `then` 在这个样本里没有被识别。建议给用于判定返回类型的程序提供标准 Promise 声明，并覆盖这种没有 `async` 关键字的写法。[检查器配置](../tools/forge/view-components.mjs#L32) · [静态诊断](../tools/forge/view-declarations.mjs#L150) · [运行时断言](../assets/forge/runtime/cocos-bridge.ts#L157)

### 8. 原生热更在断线重试时丢失已验证的下载进度

清单含两个文件 A、B。第一次完成 A 后下载 B 断线，重新创建更新器并重试同一清单，下载顺序为 A、B、A、B，第二次的 `reusedFiles` 为 0。重试只检查正式发布目录，失败清理会删除暂存目录里已经校验的 A。建议按清单身份和文件摘要保留可复用的已验证内容，保留激活前的版本竞争检查。回归应同时满足重试只下载 B、迟到任务不能改写获胜版本。[文件复用判定](../assets/forge/runtime/pal-native.ts#L300) · [暂存清理](../assets/forge/runtime/pal-native.ts#L382)

### 9. 隐藏面板显示后，列表可能重复消费同一次拖动

列表仅在 `mount` 时读取原生滚动所有权，Cocos 适配器按 `ScrollView.enabledInHierarchy` 判定。在隐藏面板上挂载时会装上后备拖动监听，显示后原生 ScrollView 开始工作，这个监听仍在。用可切换所有权的节点宿主复现，原生移动 10 单位并派发同一次拖动后，内容移动了 20 单位。建议在所有权变化时切换监听，或在处理拖动和回弹时读取当前所有者。回归覆盖隐藏时挂载、显示后拖动及原生回弹。[挂载时取值](../assets/forge/runtime/virtual-list.ts#L50) · [后备拖动监听](../assets/forge/runtime/virtual-list.ts#L350) · [Cocos 判定](../assets/forge/runtime/cocos-bridge.ts#L352)

## 低优先级

### 10. 每日补给核对完成后，商店仍显示待核对

首次读到旧单歧义时，商店会缓存 `pending-recovery`。通过 `reconcileLegacyOrder` 完成补发后，样本里的收据已经提交，余额增加了 20 钻石，同一会话重新打开商店仍显示「查询到账状态」，直到玩家再点一次。建议在核对成功时更新对应订单的资格信号，其他商品和日期继续使用各自的缓存。[资格缓存](../assets/code/lobby/account/AccountStore.ts#L74) · [核对入口](../assets/forge/core/storage-receipts.ts#L256) · [按钮状态](../assets/code/lobby/shop/LobbyShopPopup.ts#L34)

## 兼容性与验证范围

Web 的启动顺序符合前轮约定。启动入口先等待独占写入权，再打开普通存储和事务账本。占用时第二个标签页会收到启动提示。此行为与第 1 项发生在同一持锁会话内的写入顺序问题可以分别回归。[启动顺序](../assets/boot/GameRoot.ts#L108) · [独占写入](../assets/forge/core/web-storage-writer.ts#L34) · [持锁与接管用例](../tests/save-recovery.test.ts#L190)

本轮采用 OCR 委托模式，由 Codex 审查工作区相对 `ae4a922` 的差异。审查开始时共 75 个变更文件，56 个可审文件逐一完成，跳过 0 个，可审范围覆盖率 100%。工具默认排除 14 个文档或元数据文件、5 个测试文件。另运行了完整 Node 测试，并用内存存档、节点宿主、下载适配器和编译器内存样本复核上述问题。

ESLint、`npm run check`、`npm run typecheck` 均通过，Node 测试 71/71 通过。整套 `npm run verify` 停在 Prettier，报告两份已有的 Gemini Markdown 格式差异。本轮的滚动实验使用节点宿主，微信和抖音真机帧耗仍待采样。
