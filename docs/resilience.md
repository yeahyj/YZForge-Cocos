# 存档诊断、迁移与故障演练

交易写入和核对流程见[存档 v2](save-v2.md)，切换玩家和槽位见[玩家会话](sessions.md)。怀疑存档损坏时，先暂停该命名空间的写入，保留原始现场。不要先调用 `flush()`、重开账本或删除日志。

## 只读检查

`storage.inspect()` 查看活跃会话中的待写数量、收据和回放进度。需要检查磁盘副本，或者日志损坏导致会话无法打开时，直接把**物理后端**、精确的命名空间前缀和完整物理键清单传给 `inspectSave`。前缀使用项目的存档前缀或已选中玩家的 `session.storage.prefix`。

```ts
import { inspectSave, type MiniGameStorageApi, type TransactionalPersistStore } from '@forge/core';

function inspectPlayer(storage: TransactionalPersistStore, api: MiniGameStorageApi) {
    return inspectSave(storage.disk, storage.prefix, api.getStorageInfoSync().keys);
}
```

读取前取得独占写入权，直到检查或导出结束。后端由应用自行提供，键清单可来自小游戏的 `getStorageInfoSync().keys`、Web Storage 的 `length` 和 `key(i)`，或测试后端的 `files.keys()`。若外部工具改过小游戏存储，先让后端 `invalidateIndex()`。列出的键消失或读取前后 WAL 改变会抛出 `FORGE_STORAGE_SNAPSHOT_CHANGED`。漏列的普通键和并发改写无法全部检测，调用方负责清单完整性与隔离。

检查只读磁盘，不刷盘、不重放到宿主，不包含帧末待写值。每次只查一个前缀，排除所有 `@ns/` 子空间。项目的多个根前缀应互不重叠。结果只有计数和日志状态，不含账号、键名、业务值或票据。

| 字段                               | 含义                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `journal`                          | `absent` 无日志。 `pending` 日志有效，统计按内存回放后的内容计算。 `corrupted` 或 `incompatible` 时仅统计底层副本，不能据此推断是否已发放。 |
| `physicalSlots` / `records`        | 前者是实际读到的物理条目数，含 WAL。后者是逻辑键数，含收据和归档。                                                                          |
| `damagedSlots` / `missingReplicas` | 前者统计路径、封装、校验或 JSON 异常的槽位。后者统计缺单侧副本的键。                                                                        |
| `differentSequences` / `conflicts` | 主备序号不同可能是普通偏好保留了上一版。序号相同、内容不同需核对。                                                                          |

完整性检查不执行项目的 `validate` 或 `validateState`，不会检测到两份同时消失的独立收据。涉及支付必须用可信的独立发放记录核对。

## 显式导出

仅在用户明确要求导出时调用 `exportSave(storage.disk, storage.prefix, physicalKeys)`。返回冻结的 `SaveSnapshot`，可用 `JSON.stringify` 序列化。格式为 `forge-snapshot-v1`，`prefix` 保留原前缀，`entries` 是原始物理键和值的二元组，连同未回放的 WAL 及损坏数据一起保留。即使键清单漏掉 WAL，工具也会单独读取它。

**快照含明文账号和业务数据，可能包含支付凭据。** 工具不会自动记录、上传、修复或覆盖数据。只在受控环境使用保密副本。测试中可用 `new FaultStorage(snapshot.entries)` 构建独立后端，在副本上演练恢复。不要把未经验证的外部快照导入线上会话。

## 演练版本迁移

为每个支持的历史版本准备脱敏 JSON 样本。用 `verifySaveMigration` 执行与正常读档相同的逐版迁移和校验。工具分别从同一份序列化输入运行两次，比较写回内容，再按当前版本重读。测试仍需断言升级后应保留的业务字段。

```ts
import assert from 'node:assert/strict';
import type { PersistKey } from '@forge/contracts';
import { verifySaveMigration } from '@forge/core';

const volume: PersistKey<number> = {
    id: 'volume',
    version: 2,
    defaultValue: () => 1,
    validate: (n): n is number => typeof n === 'number' && n >= 0 && n <= 1,
    migrations: { 1: (old) => typeof old === 'number' ? old / 100 : undefined },
};
assert.equal(verifySaveMigration(volume, { version: 1, value: 65 }), 0.65);
```

迁移函数应同步、无外部副作用。缺少中间步骤、版本超前、异步返回、最终值校验失败或两次结果不同都会抛错。两次输出一致只验证了该样本，仍需覆盖边界值和异常输入。

## 复现故障

```sh
node --import ./tools/forge/register-tests.mjs --test tests/storage-faults.test.ts tests/storage-audit.test.ts
```

[FaultStorage](../tests/helpers/fault-storage.ts) 的 `arm` 清空调用轨迹并安装故障规则。按 `index`、`op`、`key` 和 `before` / `after` 选择触发点。返回 `fail` 让该次调用抛错，返回 `crash` 让后续 I/O 一律失败。写入后的报错保留已写数据，可模拟丢失回执。用 `restart()` 只复制磁盘字节，重新打开会话验证结果。

[逐步断电测试](../tests/storage-faults.test.ts) 遍历第 16 单提交、关联进度写入、收据封段的每次 I/O，并在重启回放的每次写入和删除前后再次断电。校验恢复后的物理字节、余额、进度、归档及原单重试结果。固定种子 `0x2c3e47` 的 800 步状态机另测乱序、取消、迟到、回滚、重复回调与重启。

故障模型假设单次同步写入能整体生效或保持原值。设备上的写入持久性、跨进程争用、实际配额以及真实 SDK 票据仍需按[渠道测试](channel-testing.md)验证。
