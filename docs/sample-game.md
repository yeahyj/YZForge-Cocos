# 果园示例怎么改

果园、钱包和补给商店都在 `assets/code/`。启动入口负责装配分包和共享钱包。换题材时按业务替换这部分、配表和对应资源即可。通用的信号、账本、视图绑定和兑换计算保留在 `assets/forge/`。

## 新增一关

1. 在 [crops.xlsx](../config-tables/crops.xlsx) 的业务页新增一行，填写新的作物 `id`、唯一的 `stageId`、`name`、`subtitle`、正整数 `growMs`、`goldPerFruit`、`yieldCount` 和 `spriteKey`。关卡编号可以不连续。先复用已有的 `plum`、`peach` 或 `orange` 就能运行。
2. 需要新树形时，将贴图加入战斗资源包，在 [battle-contract.ts](../assets/code/shared/contracts/battle-contract.ts) 给 `BattleAssets` 和 `resolveRipeTreeAsset` 补上对应资源键。
3. 执行 `npm run generate` 和 `npm run verify`。打开大厅，超过三关后前两个按钮用于选关，第三个按钮显示页码并翻页，末页可回首页。翻页自动选中该页第一关。大厅与果园按生长时间和采摘员移动时间中的较大值确定每轮时长。下一轮的奖励若会使金币超过安全整数上限，页面会暂停采摘，玩家仍可结算已有收获并返回大厅。

作物表的 `##type` 使用 Luban 的 `int#range=[1,2147483647]` 约束成熟时间、单颗金币和单次产量。[forge.config.json](../forge.config.json) 中的 `luban.safeProducts.crops` 还会检查单次收益乘积在 JavaScript 安全整数范围内。单行编辑预检、写表、生成和过期检查都会执行这两项校验。

[Luban 配置](../forge.config.json) 的 `luban.projections.stages` 从严格导出的 `crops` 中按顺序选出 `stageId`、`name`、`growMs`。这些字段决定大厅标题、提示与开局参数。原表和索引在同一次生成中落盘，参与相同的路由、过期检测和资产身份校验。

| 使用方 | 生成文件                              | 加载与查询                                                                                                |
| ------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 大厅   | `assets/res/lobby/config/stages.json` | `HomePage.tables` 注入 [StageCatalog](../assets/code/lobby/home/LobbyHomeViewModel.ts)，按 `stageId` 选关 |
| 战斗   | `assets/res/battle/config/crops.json` | `StagePage.tables` 注入 `TbCrops`，按同一个 `stageId` 取得详细参数                                        |

要为其他分包生成索引，在 `luban.projections` 下用目标文件名去掉 `.json` 作为键，指定 `source` 和 `fields`。配置 `key` 后会检查唯一性。目标沿用 `dataOut`，需要变更位置时用 `dataRoutes` 指定分包。缺列、重复键或输出重名会报告 `FORGE_LUBAN_PROJECTION`。索引由工具从已注册的源表生成，无需重复登记工作簿或手写关卡清单。

## 配置一件商品

编辑 [shop_items.xlsx](../config-tables/shop_items.xlsx)，用 `shelf`、`cardStyle`、`sort` 和 `iconKey` 选择货架、模板、顺序及图标。付款选 `PayFree` 或 `PayCurrency`，在 `reward` 填奖励，按需组合以下规则。每类规则在一件商品上使用一次。

- `RuleUnlockAfter` 在指定前置商品成功购买一次后解锁。
- `RuleFirstBonus` 对首次成功购买应用奖励倍率。余额不足或事务失败不会消耗首购资格。
- `RuleLimit` 支持每日和终身限购。每日单次免费商品按商品编号与游戏日期生成固定收据，跨天由游戏日历驱动。单次与多次额度共享每日计数，从 1 次上调至 2 次时，已领过的玩家当天还能再领 1 次。

每件商品保留最近 31 个有记录的游戏日，使用同一日历规则下按日期排序的键。校时返回旧日时沿用原计数，已归档日期返回 `pending-recovery`。首次读取 v1 记录时迁移其唯一的日期与次数，早期版本已覆盖的日期无法从这一记录重建。限购和首购记录按有效序号选择主备槽，同序冲突等待核对。

货架容纳得下时使用预制体布局。超出时按卡片宽度换行，三个货架共享纵向滚动区，钱包和关闭按钮固定。执行 `npm run test:preview` 会临时增加两件商品并验证滚动、关闭和恢复默认布局，不会写入商品表。

[AccountStore](../assets/code/lobby/account/AccountStore.ts) 的 `inspectGoods` 读取展示信号，`purchase` 在事务内重新读取当前次数、余额和原订单。两条路径都把快照交给纯函数 [evaluatePurchase](../assets/code/lobby/account/ShopPurchase.ts)。它依次处理待核对、前置解锁、限购和余额，并用 `planExchange` 先校验支付能力再计入奖励。同币种兑换也不能提前花掉本次奖励。

奖励填写正整数。报价金额无效时，商品卡返回 `invalid-offer` 并显示商品编号。奖励会使余额超出安全整数范围时，返回 `balance-full`。这两种状态都会停用该商品的按钮，其他商品和大厅红点仍可正常使用。

自动订单在资格通过后分配编号。重试已预留的付费订单时复用编号和原报价。收据、钱包和购买次数一起提交。要确认四关翻页、组合限购、跨天和陈旧报价行为，运行 `node --import ./tools/forge/register-tests.mjs --test tests/sample-game.test.ts`。

默认金币箱用 40 钻石兑换 10 金币。调整汇率时，请把首购倍率和限购礼包纳入计算，确保同一批金币换成钻石再换回金币后不会增值。

## 核对商店订单

**首购挂单。** 如果挂单的原报价含首购倍率，但另一个订单已用掉资格，重试会返回 `pending-recovery`。原报价保持不变，本次不会扣款或发奖。通过 `account.wallet.receipts.listPending()` 找到原单，独立核对扣款与到账记录。仅在确认该单未扣款、未发奖且已取消时，用 `reconcilePending` 对该单返回 `{ action: 'cancel' }`，对其他单返回 `{ action: 'keep' }`。原单再次尝试会返回 `cancelled`。如已扣款或证据不充分，保留原单，交由支付渠道和业务方核对处理。

**每日单次免费补给。** 收据无法确认时，首次领取会记录待核对的游戏日，跨日重启后仍保留。后续日期的异常不会覆盖该记录。请先核对这次领取，再处理其他日期的收据。

拿到原始报价和独立到账证据后，调用 `account.reconcileDailyFree(goodsId, originalDay, originalQuote, evidence)`。凭据中的 `ledgerId` 指向 `account.wallet`，`orderId` 用 `dailyFreeOrderId(goodsId, originalDay)` 生成。`delivery` 为 `not-granted` 时补发，为 `already-granted` 时只修复记录。该入口将收据、余额、首购与限购标记一起提交，并同步更新关联解锁与红点。重复核对同一笔不会再次发奖。

## 替换示例和切换存档

- 页面声明通过 `tables` 加载本分包数据，视图用 `bindText`、`bindProgress`、`bindEnabled` 等绑定信号。商店复用卡片时，`bindSprite` 负责在退场后恢复原图并释放租约。保留生成的 `*Binding.ts` 管线，调整节点后重新生成。
- 旧关卡常量已移除。创建大厅模型时传入 `new LobbyHomeViewModel(account, stages)`。测试可用 `parseLubanTable(StageCatalog, rows)` 创建索引。
- [Project](../assets/boot/Project.ts) 使用新的存档命名空间，旧存档不导入。接入自己的产品时为产品与账户选择独立的 `savePrefix`。
- 当前收据损坏且无法恢复时，账本报告 `FORGE_RECEIPT_UNCERTAIN`。示例把未确认的战斗奖励连同原局号保存下来。取得独立到账证据后调用 `wallet.reconcileBattleReward(evidence)`。自定义订单可用 `receipts.reconcileOrder(order, evidence)` 核对。复用原订单号，避免重复发奖。
