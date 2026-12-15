# 渠道接入与回归测试

从 `@forge/runtime/channels` 引入 `GameSdk`、适配器和模拟器。每次游戏会话用独立的 SDK 实例和应用 `Scope`。页面调用传页面自己的作用域。

## 会话与全屏状态

| 观察点                | 转换和处理                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sdk.inspect().phase` | `idle → starting → ready`。多次初始化共享同一个 Promise。初始化失败进入 `failed`，关闭后新建会话重试。任意阶段调用 `close()` 进入 `closing → closed`。       |
| `fullscreen.kind`     | `rewarded`、`interstitial`、`cashier` 共用一个位置，空闲时为 `null`。每次占用分配独立 `id`，旧回调无法改变下一轮状态。                                       |
| `fullscreen.phase`    | `idle → loading → showing → idle`。视频确认展示或请求平台支付时进入 `showing`，失败时可从加载直接退出。收到中断信号后进入 `cancelling`，宿主返回后释放位置。 |
| `rewarded`            | 激励视频超时或页面关闭后可能处于 `settling`。用户已收到结果，宿主界面仍可见。只在 `status === 'completed'` 时处理奖励。                                      |
| `requests`            | `pending` 是业务仍在等待的请求数，`physical` 是尚未完成的底层任务数。撤销授权后前者可能先归零。                                                              |

## 接入真实宿主

1. 在应用启动时使用 `createPlatformSdkAdapter(config, runtime, platforms)` 选择宿主，传给 `GameSdk`，等待 `initialize()`。把前后台事件转给 `notifyVisibility(visible)`。需要用户手势的录屏、快捷方式等调用直接放在点击回调里。
2. 适配器在加载前检查取消信号，在视频真正展示时通知 `onShown`。广告和付款的 Promise 应等原生界面结束及清理完成再结算。自定义适配器用 `stop()` 终止在途任务，`dispose()` 释放资源。若宿主一直不返回且停止实现也无法终止请求，`close()` 会继续等待。
3. 传入 `privacy` 后，撤销授权会中断受保护的等待并请求停止录屏。已经展示的广告或调起的支付可能稍后才返回。订单使用稳定订单号和服务端验单，收到 `pending-recovery` 后保留原单，恢复授权后调用 `recoverPendingOrders()`。平台收银界面返回本身不足以发放权益。
4. 离开页面时释放页面作用域。结束应用会话时等待 `sdk.close()`，处理 `SDK_CLEANUP_FAILED`。同步释放作用域也会触发关闭。

`sdk.createPurchases` 创建的购买和补单流程归当前 SDK 会话所有。开始关闭后，旧对象的新请求以 `FORGE_SCOPE_DISPOSED` 拒绝。关闭会等待已发起的渠道操作结束，尚未发奖的验单结果留给下一次会话重新核对。已经开始的渠道确认可以完成票据清理。自定义驱动及服务端验单应能在有限时间内结束，切换账号前等待关闭完成，再释放账本。

## 撤权与迟到回调

- 调用 `recorder.stop(owner)` 后若在结果返回前撤权，等待会以 `FORGE_PRIVACY_BLOCKED` 结束。SDK 仍会请求宿主停止正在进行的录屏。重新同意后，`snapshot()` 继续隐藏旧录像的路径和时长，新录制成功后才显示新数据。
- 自定义支付驱动应在 `requestPayment` 内等待 `cashier.requestPlatformPayment`。驱动返回或抛错时收回调用权，后续请求会得到 `SDK_CASHIER_EXPIRED`。已打开的原生收银台仍会独占全屏位置，直到平台操作结束。
- 恢复流程对同一订单的不同渠道票据分别验单和确认。若原收银台迟到返回一张已由补单流程确认的票据，SDK 会忽略它。确认失败的票据仍保留用于重试，同一订单只发放一次权益。

## 手动推进宿主事件

下面的代码可用于 Node 测试。模拟器自动完成初始化，支持手动控制登录、两种视频广告和平台收银台。传入 `{ manualInitialize: true }` 还可控制初始化成功、失败或延迟。

```ts
import { Scope, SystemClockDriver } from '@forge/core';
import { createSdkScenario, GameSdk, standaloneGameConfig } from '@forge/runtime/channels';

const owner = new Scope('test');
const scenario = createSdkScenario();
const sdk = new GameSdk({
    owner,
    adapter: scenario.adapter,
    config: standaloneGameConfig,
    runtime: { platform: 'web', preview: true },
    clock: new SystemClockDriver(),
});
try {
    await sdk.initialize();
    const result = sdk.ads.showRewarded('video', owner);
    await Promise.resolve();
    const ad = scenario.pending('rewarded');
    ad.shown();
    ad.resolve({ status: 'completed', completedCount: 1, simulated: true });
    console.log(await result);
} finally {
    await sdk.close();
    owner.dispose();
}
```

`scenario.inspect()` 列出调用编号、类型和取消状态。`scenario.pending('login', 1)` 取第二个尚未结束的登录请求。可先完成第二个，再对第一个调用 `reject(error)`。取消后模拟器保留请求以测试迟到回调，直到调用 `resolve`、`reject` 或关闭会话。

需要快速预览时可选 `createMockSdkAdapter()`，通过 `sdk.simulation` 控制下一次登录和广告结果。手动场景使用 `scenario` 句柄，`sdk.simulation` 为空。模拟器无法验证平台真实手势限制、广告填充或支付到账，发布前仍须在目标渠道验证。

运行 `node --import ./tools/forge/register-tests.mjs --test tests/sdk-state-machine.test.ts` 可复测初始化、撤权、乱序、互斥和支付补单。
