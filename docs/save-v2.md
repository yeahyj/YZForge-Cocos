# 存档 v2 接入与故障恢复

[启动示例](../assets/boot/Project.ts)使用独立前缀 `yzforge:v2:`。新项目请为自己分配稳定的项目名和格式版本。磁盘封装为 `forge-save-v2`，不会自动迁移或清除旧命名空间。旧数据仍占用宿主容量。已经上线的游戏切换前缀前，应先核对未结交易与服务端发放记录。

## 选择写入方式

- 音量、提示开关等普通偏好用 `app.persist.set`，同帧合并。需要区分缺失、恢复、损坏和版本过新时用 `read`。检查 `flush().failures`，处理失败原因后可再次刷盘。
- 余额、库存和奖励通过 `app.storage.openLedger` 打开账本，用 `commitReceipt` 连同收据提交。业务状态在 `validateState` 边界校验。同一账本复用订单号时必须保持渠道、商品及原始载荷一致。
- 同一事务内只操作一个命名空间。回调同步计算状态，提交成功后再发通知。涉及外部支付时先用 `prepareOrder` 保存待确认记录，验单、核对收款人和发放资格后再提交。重试沿用原单号。

```ts
import type { TransactionalPersistStore } from '@forge/core';

export function grant(storage: TransactionalPersistStore, orderId: string) {
    const ledger = storage.openLedger({
        ledgerId: 'inventory',
        initialState: () => 0,
        validateState: (n): n is number => Number.isSafeInteger(n),
    });
    return storage.commitReceipt(ledger, {
        orderId,
        channel: 'quest',
        productId: 'token',
        payload: { amount: 1 },
        applyState: (count, receipt) => count + receipt.payload.amount,
    });
}
```

首次返回 `committed`，同单重试返回 `duplicate`。如果还要同时保存关联进度，在 `commitReceipt` 第三个回调里调用同一个 `storage.set`。

需要界面按单订阅时，在 `computed` 或 `effect` 中调用 `ledger.observeReceipt(orderId)`。末个观察者释放时账本移除订阅。未订阅的派生值只在读取时核对版本，变更历史最多保留最近 64 个不同单号。历史已被淘汰时，下次读取会重新核对收据。

## 小游戏预算与诊断

[默认 Cocos 宿主](../assets/forge/runtime/cocos-app.ts)为小游戏选择同步后端，为浏览器取得独占写入权。小游戏需要启用容量预算时，可在应用启动前用同一个 `wx` 或 `tt` 对象创建后端。默认启动过程会复用它。下例的 4 MiB 仅为项目预算示例。

```ts
import { createMiniGameStorageBackend, type MiniGameStorageApi } from '@forge/core';

export function configureSave(api: MiniGameStorageApi) {
    return createMiniGameStorageBackend(api, { budgetBytes: 4 * 1024 * 1024 });
}
```

同一宿主对象的所有命名空间共享键索引和预算。首次遇到可能为空串的缺键时枚举键，后续增删同步更新索引。查询已知缺失的键时直接返回，不再调用宿主。外部工具绕过后端改动存储后，**先调用 `backend.invalidateIndex()` 再读取**。这只使键列表和容量统计失效，修改已打开账本的内容还需关闭并重开存档。多个进程、设备或不同宿主对象之间仍需自行协调写入。

给后端包装日志或计时功能时，保留原 `storageIdentity`，将读写和删除按原键、原值同步转发至同一后端。这样事务会共用容量预检，重启后也能在预算调低时回放已提交日志。会改变物理键空间或存储内容的适配器需要独立身份，并按实际物理大小实现自己的预算策略。

`budgetBytes` 在首次创建时指定。预算按宿主**所有**键和值的 UTF-8 字节数计算，非字符串值按 JSON 估算。检查事务峰值时计入写前日志（WAL）和双副本的增长量，保守地忽略本批将释放的空间。首次预算检查或容量诊断会读一遍已有值，后续随写入增量维护。宿主的实际配额、单键限制和文件系统开销需另行验证。

| 入口                                                | 返回内容                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage.inspect()`                                 | 普通待写键数 `pendingCount`、已开账本数 `ledgerCount`、待确认收据数 `pendingReceiptCount`、活跃订阅订单数 `observedOrderCount`、归档段数 `archiveSegmentCount` 和日志状态 `journalPending` |
| `storage.inspect().miniGame` 或 `backend.inspect()` | 物理键数 `keyCount`、键列表枚举次数 `indexScans`、已用字节 `usedBytes` 与可选的 `budgetBytes`。其他后端没有 `miniGame` 统计                                                                |

## 归档和核对

经济账本打开时和收据查询时均读取主备槽，以序号更新的有效副本为准。两份有效副本同序号却内容不同，账本拒绝打开，收据交给核对流程。普通键默认在主槽有效时直接返回。经济资格等关联键可在 `PersistKey` 上声明 `readMode: 'newest'`，通过 `read` 读取最新有效副本，同序冲突时处理 `corrupted` 状态。普通键首次写入发生回执异常时会尝试撤销刚写入的槽，若宿主持续拒绝回滚，检查写入错误的 `details.rollbackErrors`。

正整数结尾、无前导零的单号按前缀分组。以 `grant:1` 到 `grant:16` 为例，第 16 单提交时若前 15 单都已提交且主备一致，就封存整段。段内相同的原始报价只存一份，每笔保留自己的序号和时间。段、索引、余额及单条副本的移除在同一笔 WAL 内生效。相邻段合并索引，最多保留 128 个区间。缺号、乱序未成段、随机单号和超出区间上限的订单保留独立收据。没有按时间或空间自动淘汰付款凭据的策略。

**不要单独恢复余额文件。** 查询收据时，即使余额副本的区间索引没有登记对应段，也会检查该段的主备槽。磁盘仍有段记录却找不到对应索引、归档序号领先于账本或段损坏时，缺少独立凭据的单号均须先核对。逐单核对只写回这一单，原段仍保留。如果账本中的挂单已有终态归档，打开时会拒绝加载，需先从同一时点的完整备份恢复并核实到账情况。

**按封段峰值预留空间。** 第 16 单需要在旧副本仍占用空间时写入整段和 WAL。即使剩余空间能容纳一笔独立收据，也可能无法完成封段。应当为原单腾出空间后重试，不能为绕过预算改用其他单号。对多个前缀交错使用同一序号的业务，同一前缀内可能始终缺号，此时容量随订单数增长。压测时请覆盖实际订单分布。

| 情况                                                  | 处理方式                                                                                                   |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `FORGE_STORAGE_BUDGET_EXCEEDED`                       | 预算不足，尚未提交。先清理可再生缓存或调整下次启动的预算，再按原单重试。                                   |
| `journalPending` 为真                                 | WAL 已写入而回放受阻时，已提交内容仍可读。恢复宿主后调用 `flush()`，下一次写入或重启也会重放。             |
| `FORGE_STORAGE_COMMIT_UNKNOWN`                        | 写入报错且无法确认日志内容。暂停写入，保留现场，释放后重开会话，按原单查询结果。                           |
| `FORGE_RECEIPT_UNCERTAIN`                             | 主备均不可用，或账本与归档不一致。`tryCommitOrder` 返回 `pending-recovery`，保留票据并核对独立的到账记录。 |
| `FORGE_STORAGE_CORRUPT`、`FORGE_STORAGE_INCOMPATIBLE` | 账本或日志无法安全恢复，或需要新版客户端。保留原数据并使用可信备份或相应版本恢复。                         |

取得独立证据后调用 `ledger.reconcileOrder(input, { ledgerId, orderId, delivery })`。确认已发放用 `already-granted` 补记凭据，确认漏发且仍有资格用 `not-granted` 原子补发。核对损坏段只修复指定订单，邻单继续等待证据。支付成功票据本身无法证明本地发放结果。独立收据的两个槽都被删除时，本地无法区分缺失和从未下单，真实支付仍需要服务端幂等记录。

## 复跑与比较

```sh
npm run bench -- --sample orchard
node --import ./tools/forge/register-tests.mjs --test tests/storage-archive.test.ts tests/storage-budget.test.ts tests/save-recovery.test.ts tests/storage-ledger.test.ts
```

以下为果园模板的专项基准。其他工程直接运行 `npm run bench` 测试通用账本。

[基准脚本](../tools/forge/bench.mjs)用空串模拟小游戏缺键，连续购买后重开并复核首、中、末三单。`storage.miniGame` 输出扫描、键数和常驻字节。`storage.bytes`、`walBytes` 是内存后端 1,000 次购买的累计写入量。封段时会集中读取和移除前 15 单，真机还需测该次提交耗时。以下为 Windows、Node v25.2.1 同一商品样本的结果。

| 场景            | 键清单扫描 | 返回键名总数 | 常驻键数 |  值字节数 |
| --------------- | ---------: | -----------: | -------: | --------: |
| 优化前 1,000 次 |      4,006 |    4,028,008 |    2,008 |   832,648 |
| v2 1,000 次     |          1 |            0 |      148 |   109,412 |
| v2 10,000 次    |          1 |            0 |    1,258 | 1,066,436 |

1,000 次连续购买的键值总量最终为 118,186 字节，写入过程峰值 `peakKeyValueBytes` 为 125,634 字节，单次相对写入前的最大增量 `peakOrderGrowthBytes` 为 4,994 字节。预算检查还需覆盖其他重放顺序，预留量可能更高。10,000 次购买后逐单订阅再释放，活跃订阅订单数回到 0。

补查未登记归档后，通用内存后端每 1,000 次购买的读取由 9,986 次增加到 11,862 次。模拟小游戏利用共享键索引跳过已知缺键，相同样本的宿主读取由 9,986 次降至 7,856 次。10,000 次购买的宿主读取由 100,002 次降至 78,746 次。这些数字统计读取调用次数，真机耗时需在目标平台测量。

`storage.interleaved` 用奇数编号结算 1,000 场战斗、偶数编号购买 1,000 次。两个前缀均无法合段，常驻 4,006 键，键值合计 1,126,232 字节，键清单扫描仍为 1 次。

首次枚举时模拟宿主为空，故返回键名总数为零。已有存档的首次扫描量随存量键数增长。商品种类、原始载荷和订单号分布都会影响压缩率。
