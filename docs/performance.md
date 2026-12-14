# 资源预算与性能验收

## 大状态回放基准

`npm run bench -- --sample replay --save temp/replay-base.json` 使用 1000 个实体，每个动作只替换其中一个。测量记录 300 步、完整验证以及从第 240 步快照跳到第 299 步的中位耗时，附带序列化字节数和快照数。复测运行 `npm run bench -- --sample replay --baseline temp/replay-base.json`。请在同一台设备、同一 Node 版本上比较。默认框架基准和回放基准各自保留独立报告。

## 选择预算

`createCocosApp` 在应用作用域内创建缓存和 `app.memory`。传入 `resources.tier` 可直接选择档位，也可以提供已获授权的 `resources.hardware` 给 `evaluateInitialHardwareTier` 推断。显式档位优先。没有设备数据时按 `medium` 启动，不主动读取设备标识。

| 档位   | 闲置缓存上限 | 并发冷加载 |
| ------ | -----------: | ---------: |
| low    |        8 MiB |          2 |
| medium |       32 MiB |          6 |
| high   |       64 MiB |          8 |

`resources.maxLruBytes` 与 `resources.maxConcurrentLoads` 可分别覆盖默认值。缓存预算只约束没有租约的资源。`0` 字节表示归还最后一个租约时立即逐出。资源大小按后端、资源键、项目配置的 `resources.defaultAssetBytes` 依次选用，缺省为 64 KiB。Creator 纹理按像素估算，图集可能重复计入多个帧，进程占用须另测。

```ts
// owner 随界面或玩法会话结束。
const portrait = await app.assets.acquire(portraitKey, owner, 'critical');
await app.assets.preload(firstScreenKeys, owner);
const completed = await app.memory.prewarm(nextScreenKeys, owner, 2);
```

- `critical`、`normal`、`background` 按顺序调度，同级按入队次序执行。相同键合并成一次物理加载，尚未开始的任务采用当前等待方的最高优先级。最后一个等待方被销毁时取消排队。已交给驱动的加载会继续，迟到租约由作用域归还。
- `preload` 的租约由调用方作用域持有。`prewarm` 在下一次帧更新前以后台优先级开始一批，完成后立即归还租约，下一帧再启动后续批次。返回完成的整批资源数。随时可能被逐出，使用时仍需获取租约。
- `app.assets.inspect()` 提供 `queuedCount`、`runningCount`、`residentBytes` 和租约等全局统计。`app.assets.inspectBundles()` 返回各分包的资源键、估算字节、活跃租约与在途数，适合排查退出界面后残留的引用。诊断时按需调用。缓存仅记住最近逐出的 256 个键，重复加载统计及已逐出键的冲突检查也限于这批键。

## 自定义资源驱动

在 `AssetBackendDriver.dependencies(key)` 中同步返回依赖键数组。缓存会先取得依赖，再占用一个并发名额执行 `load(key, dependencies)`。第二个参数是按声明顺序排列的资源对象。即使并发上限为 1，父资源也能等待子资源加载完成。依赖环会导致加载失败。

父资源等待期间，加入或取消请求会同步更新尚未开工的依赖优先级。共享依赖按所有等待方的最高优先级调度。

依赖租约持续到父资源从缓存逐出并完成 `release`。返回的 `byteSize` 只填写父资源自身大小。共享依赖的物理驻留只统计一次，闲置预算会向各父项计入依赖成本。声明循环依赖会触发 `FORGE_ASSET_DEPENDENCY_CYCLE`，错误的 `details.cycle` 包含闭合的依赖路径。

驱动内部不要再向同一缓存发起 `acquire` 或 `preload`。同步调用会收到 `FORGE_ASSET_DRIVER_REENTRY`。跨 `await` 后无法可靠识别调用来源，等待同一队列的资源会占住当前并发名额，直至请求完成或超时。

## 加载超时与资源归属

在 `createCocosApp` 的 `resources.loadTimeoutMs` 或独立 `AssetCache` 的 `loadTimeoutMs` 配置冷加载时限，默认 30,000 毫秒，接受 1 到 2,147,483,647 的整数。时限从首次入队算起，包含排队、依赖等待和宿主加载。后续请求共享相同的截止时间。整条队列共用一个定时器，宿主暂停脚本期间无法执行超时回调。

超过时限时，等待方收到 `FORGE_ASSET_LOAD_TIMEOUT`。检查错误 `details` 中的资源标识、阶段、耗时、排队数、直接依赖及正在执行的资源标识（最多 16 项）。若在处理驱动或依赖异常时发现超时，`details.cause` 保留原始异常。

尚未开始的请求会移出队列，已经没有其他等待方的排队依赖也会取消。已经交给宿主的任务在实际结束前继续占用并发名额并持有依赖，迟到的资产会直接归还，期间再次请求同一键会收到原超时错误。关闭缓存会拒绝未完成的等待方，并在宿主返回时回收资源。

`await app.assets.whenIdle()` 等待逻辑请求全部结束。若宿主没有回调，超时后它也能结束等待。验收时还要确认 `app.assets.inspect().runningCount` 和 `inFlightCount` 为零。若有长期处于 `timed-out` 的任务，应排查驱动是否遗漏回调、等待同队列资源或卡在宿主调用。

`app.assets.inspectResources()` 按需生成可直接序列化的快照，包含资源键、分包、路径、类型、估算字节、依赖、等待与租约数量。`owners` 按作用域编号和名称聚合，`asset-dependencies:<资源标识>` 表示父资源持有的依赖。快照不包含资产实例和作用域对象，调试名称仍可能包含业务信息。加载成功后 `elapsedMs` 固定为本次冷加载耗时。

| `state`        | 含义                         |
| -------------- | ---------------------------- |
| `dependencies` | 正在解析或等待已声明的依赖。 |
| `queued`       | 等待宿主并发名额。           |
| `loading`      | 驱动加载中。                 |
| `timed-out`    | 等待已超时，底层仍在运行。   |
| `leased`       | 已交付或正在交付租约。       |
| `idle`         | 资源位于闲置缓存。           |

## 低内存

微信和抖音宿主同时提供 `onMemoryWarning` 与 `offMemoryWarning` 时自动订阅。数值低于 10 视为 `moderate`，10 到 14 为 `low`，15 及以上或缺少等级时按 `critical` 处理。原生项目需在游戏线程通过 JSB 转发 `forge.memoryWarning`，消息使用这三个等级之一。适配器存在时框架自动注册并随应用关闭注销。自有桥接可提供 `resources.subscribeMemoryWarning` 并返回注销函数，传 `false` 关闭自动订阅。

| 等级     | 框架动作                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------ |
| moderate | 取消预热，独占的迟到结果不回填，前台共享请求继续加载。闲置缓存收缩到当前字节数的一半。已接入音频时清理闲置上下文。 |
| low      | 停止资源预热，清理闲置窗口、音频和已登记的池，清空零引用资源。告警前的在途任务结束后不再回填闲置缓存。             |
| critical | 在 low 基础上运行已登记的分包回收回调，并要求已接入的质量管理器降档。                                              |

`NodePool` 可传 `cacheForLowMemory: app.assets`，在 low 以上告警时取消节点预热并清空闲置节点。其他池或业务持有的分包可使用 `owner.own(app.memory.registerPoolTrimmer(trim))` 和 `owner.own(app.memory.registerUnusedBundleCollector(collect))`。分包由持有方判断是否已可卸载。宿主可用 `resources.onRelief` 记录回收报告，确认恢复后调用 `app.memory.resumeWarmups()` 并重新下发预热任务。

## Node 基准

```sh
npm run bench -- --save temp/bench-base.json
npm run bench -- --baseline temp/bench-base.json --save temp/bench-current.json
```

通用基准覆盖信号、模拟时钟、寻路、虚拟列表、节点池、原生事件、帧质量统计，以及模拟小游戏的 1,000 笔账本提交和重复订单校验。使用相同系统、架构和 Node 版本，在同一台机器上串行运行并停止其他构建。每项预热 5 轮后取 15 轮中位数。采样参数随报告保存，不同采样参数的基线不能混用。`--max-regression 25` 和 `--noise-ms 0.2` 是默认容差，耗时增量同时超过这两个界限时失败。存储计数和字节数不允许增加。输入不兼容或结果超限均返回非零退出码，并在 `diagnostics` 标出原因。时间数据受主机负载影响，需在相同环境复测。

带果园示例的工程可加 `--sample orchard` 复测购买和混合订单。基线与复测须使用相同套件。默认基准和下方验收工具都不加载示例。

## Creator 首屏性能复测

开启 Creator 浏览器预览，分别运行下列命令。每次会启动独立的本机 Chrome 会话。采集时保持相同的机器、浏览器、分辨率和首页内容，暂停其他构建任务。

```sh
npm run test:device -- --preview gpu --output temp/preview-gpu.json
npm run test:device -- --preview software --output temp/preview-software.json
npm run test:device -- --preview software --size 960x540 --output temp/preview-software-540p.json
npm run test:device -- --input temp/preview-gpu.json
npm run test:device -- --preview gpu --baseline temp/preview-gpu.json --output temp/preview-next.json
```

工具等待预览至少运行 60 帧、窗口可交互且资源加载结束，再在应用的真实资源缓存和作用域上采集 330 次绘制回调，每 110 次记录一个检查点。正常前台得到 329 个帧间隔。报告包含验收结果和可复用的原始 `report`，超出门槛仍会保存完整测量结果。使用 `--preview` 和 `--input` 时二选一。

`gpu` 请求硬件加速，`software` 请求 SwiftShader。浏览器无法提供渲染器信息、检测到软硬件模式不符或结束时窗口和分辨率与开始时不同都会报错。报告记录平台和渲染模式，省略显卡型号。这里测量的是本机预览首屏，玩法负载和目标设备需要单独采集。

可用 `--size 宽x高` 在隔离的 Creator 预览里指定画布像素大小，每边最多 4096 像素。工具在调整后重新预热 60 帧并核对画布。省略参数时保留原预览设置。不同分辨率、渲染模式需要各自的性能基线。

## 真机采集与离线验收

仅在测试构建显式启用。按目标渠道选择 `wechat`、`douyin`、`ios`、`android` 或 `web`，使用实验室机型分组和场景脚本版本。不要写入个人标识。采集器不自动写盘或发网络请求。

```ts
import { DeviceProfiler } from '@forge/runtime';
import { onCocosFrame } from '@forge/runtime/cocos-bridge';

const profile = new DeviceProfiler(
    {
        platform: 'android',
        deviceClass: 'lab-a',
        scenario: 'open-close-v1',
        build: buildVersion,
        tier: app.memory.tier,
    },
    app.assets,
    app.scope,
    app.ui,
);
try {
    profile.watch(app.clock, (tick) => onCocosFrame('afterDraw', tick, app.scope));
    for (let round = 0; round < 10; round++) {
        await runSameScenario();
        await app.assets.whenIdle();
        profile.checkpoint();
    }
} finally {
    profile.dispose();
}
const json = JSON.stringify(profile.report());
```

`buildVersion` 和 `runSameScenario` 由测试工程提供。先预热一次，循环执行同一组操作，例如进入页面、打开弹窗、滚动列表、逐个关闭并返回初始状态。每轮跨越多帧，在相同的稳定界面记录检查点。覆盖前后台和低内存时将触发顺序固定在脚本中。可给 `checkpoint(processBytes)` 传入实测进程字节数，每轮使用相同口径。帧采样会跳过切后台和时钟变更的间隔，使用 0.5 ms 分桶，超过约 2 秒的分位数按最长帧上报。每份报告最多 4,096 个检查点。

预览和上面的真机示例都统计应用与 UI 两棵独立的作用域树。作用域和清理回调逐节点累计，在途任务只合计两个根节点，避免重复计数。无 UI 的测试可省略 `app.ui`，此时只统计传入的应用作用域树。

每个采集器仅允许一份活动的 `watch` 订阅。停止订阅后可以重新订阅，也可以用 `recordFrame(deltaMs)` 手动记录。订阅期间调用这两个方法会抛出 `FORGE_PROFILE_ACTIVE`。

报告使用 `forge/device/v2`。创建采集器时以当前驻留量为起点，`peakAssetBytes` 包含直到导出或释放前的所有驻留峰值，包括检查点之间的短时加载。检查点的 `peakBytes` 是截至该轮的采样期峰值。预热请在创建采集器之前完成。旧版报告使用缓存全生命周期的峰值，升级后需要重新采集基线。

将测试宿主导出的 `json` 保存到本地，然后运行验收命令。

```sh
npm run test:device -- --input temp/device.json --output temp/acceptance.json --max-p99-ms 33 --max-frame-ms 80
npm run test:device -- --input temp/device.json --baseline temp/device-base.json --max-regression 10
```

- 至少 3 个检查点，帧号严格递增，所有检查点的资源在途数为 0。末轮的作用域、清理函数、作用域在途任务和活跃租约数量不得高于首轮。`summary.growth` 记录净变化和增加次数，用于定位疑似泄漏。
- 默认至少 300 个有效帧间隔。低档 p95 上限 40 ms，其他档位 24 ms。可通过 `--min-frames` 和 `--max-p95-ms` 指定项目阈值。可选的 `--max-p99-ms` 和 `--max-frame-ms` 分别限制尾部帧间隔和最慢一帧，适合排查偶发卡顿。`--max-peak-mib` 约束缓存估算峰值。`--max-process-growth-mib` 约束进程净增长，缺实测值时验收失败。
- `--baseline` 读取历史原始报告，检查平台、机型组、初始档位、场景与轮次匹配，比较 p95、p99、资源峰值及可选的进程采样峰值，默认允许增加 10%。`--output` 保存验收结果，原始报告应另存作为复测基线。输出不能指向输入或基线的同一文件，包括路径别名和硬链接。
- 缺少输入、数据不完整或超限均返回非零退出码。Node 单测仅验证统计和判定逻辑。成功判定只覆盖输入报告及所设门槛，渠道发布前仍需在目标设备执行测试。
