import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { effect, parseLubanTable, Scope, TransactionalPersistStore } from '@forge/core';
import { TbCrops, TbShopItems } from '@code/shared/contracts/cfg/schema';
import { BattleAssets, resolveRipeTreeAsset } from '@code/shared/contracts/battle-contract';
import { LobbyAssets, resolveShopIconAsset } from '@code/shared/contracts/lobby-contract';
import { BattleStageViewModel } from '../assets/code/battle/stage/BattleStageViewModel';
import { AccountStore } from '../assets/code/lobby/account/AccountStore';
import { LobbyHomeViewModel, StageCatalog } from '../assets/code/lobby/home/LobbyHomeViewModel';
import { LobbyShopViewModel } from '../assets/code/lobby/shop/LobbyShopViewModel';

const stages = parseLubanTable(StageCatalog, JSON.parse(readFileSync('assets/res/lobby/config/stages.json', 'utf8')));
const crops = parseLubanTable(TbCrops, JSON.parse(readFileSync('assets/res/battle/config/crops.json', 'utf8')));
const shopRows = JSON.parse(readFileSync('assets/res/lobby/config/shop-items.json', 'utf8'));
const shop = parseLubanTable(TbShopItems, shopRows);

function createAccount(disk = new Map<string, string>()): AccountStore {
    return new AccountStore(
        TransactionalPersistStore.open(
            {
                getItem: (key) => disk.get(key) ?? null,
                setItem: (key, value) => void disk.set(key, value),
                removeItem: (key) => void disk.delete(key),
            },
            'shop:',
        ),
    );
}

it('preserves the foreground time baseline after a rejected timestamp, including while ripe', () => {
    const stage = new BattleStageViewModel(crops, { stageId: 1, runId: 1 }, () => 'credited');
    stage.advanceTo(600);
    assert.throws(() => stage.advanceTo(0), { code: 'FORGE_SIMULATION_DELTA' });
    stage.advanceTo(600);
    assert.equal(stage.progressRatio(), 0.5);
    assert.throws(() => stage.advanceTo(Number.NaN), { code: 'FORGE_SIMULATION_DELTA' });
    stage.advanceTo(1200);
    assert.equal(stage.canHarvest(), true);
    assert.throws(() => stage.advanceTo(500), { code: 'FORGE_SIMULATION_DELTA' });
    assert.equal(stage.harvest(), true);
    stage.advanceTo(1800);
    assert.equal(stage.progressRatio(), 0.5);
});

it('records accepted time before effects can re-enter the simulation', () => {
    const stage = new BattleStageViewModel(crops, { stageId: 1, runId: 1 }, () => 'credited');
    const observer = effect(() => {
        if (stage.progressRatio() === 0.5) stage.advanceTo(900);
    });
    stage.advanceTo(600);
    assert.equal(stage.progressRatio(), 0.75);
    stage.advanceTo(900);
    assert.equal(stage.progressRatio(), 0.75);
    observer.dispose();
});

it('allocates a fresh order after a fixed order and preserves idempotent retries', () => {
    const account = createAccount();
    const vm = new LobbyShopViewModel(account, shop);
    assert.equal(vm.buy(1002, 1).ok, true);
    assert.equal(vm.buy(1003).ok, true);
    assert.equal(vm.buy(1002, 1).toast, '这笔兑换已到账');
    const reserved = account.reserveActionId();
    assert.equal(vm.buy(1002, reserved).ok, true);
    assert.equal(vm.buy(1002, reserved).toast, '这笔兑换已到账');
    assert.deepEqual([account.gold(), account.diamonds()], [110, 110]);
});

it('rolls back a first purchase made before the offer was observed', () => {
    const account = createAccount();
    const featured = shop.get(1002)!;
    assert.throws(
        () =>
            account.wallet.journal.transaction(() => {
                assert.equal(account.purchase(featured).status, 'purchased');
                assert.equal(account.inspectGoods(featured).isFirstBonusActive, false);
                throw Error('abort purchase');
            }),
        /abort purchase/,
    );
    assert.equal(account.inspectGoods(featured).isFirstBonusActive, true);
    assert.deepEqual([account.gold(), account.diamonds()], [50, 0]);
    account.wallet.journal.dispose();
});

it('explicit reservations skip paid orders even when the prior number was supplied directly', () => {
    const account = createAccount();
    const vm = new LobbyShopViewModel(account, shop);
    assert.equal(vm.buy(1002, 1).ok, true);
    const reserved = account.reserveActionId();
    assert.notEqual(reserved, 1);
    assert.equal(vm.buy(1003, reserved).ok, true);
    assert.equal(vm.buy(1003, reserved).ok, false);
    assert.deepEqual([account.gold(), account.diamonds()], [140, 60]);
});

it('does not reuse a settled run when both sequence slots are missing after restart', () => {
    const disk = new Map<string, string>();
    const first = createAccount(disk);
    const original = new LobbyHomeViewModel(first, stages).startBattle();
    assert.equal(first.settleBattleReward(original.runId, 12), true);
    first.wallet.journal.dispose();
    disk.delete('shop:account.action_sequence');
    disk.delete('shop:@backup/account.action_sequence');
    const resumed = createAccount(disk);
    const retry = new LobbyHomeViewModel(resumed, stages).startBattle();
    assert.notEqual(retry.runId, original.runId);
    assert.equal(resumed.settleBattleReward(retry.runId, 12), true);
    assert.equal(resumed.gold(), 74);
});

it('reserves around pending orders, unresolved battles and damaged receipts without changing them', () => {
    const account = createAccount();
    const wallet = account.wallet;
    wallet.receipts.prepareOrder({ orderId: 'shop.order:1', channel: 'shop.order', productId: '1002', payload: {} });
    const unresolved = { runId: 2, earnedGold: 30, harvestedFruit: 3 };
    const key = { id: 'battle.pending-rewards', version: 1, defaultValue: () => [unresolved], validate: Array.isArray };
    wallet.journal.set(key, [unresolved]);
    wallet.journal.disk.setItem('shop:receipt/account.wallet/battle%3A3', 'broken');
    assert.equal(wallet.reserveActionId(), 4);
    assert.equal(wallet.receipts.getReceipt('shop.order:1')?.status, 'pending');
    assert.deepEqual(wallet.listPendingBattles(), [unresolved]);
    assert.throws(() => wallet.receipts.getReceipt('battle:3'), { code: 'FORGE_RECEIPT_UNCERTAIN' });
});

it('retries the original battle if the outer transaction aborts after a successful settlement', () => {
    const account = createAccount();
    const wallet = account.wallet;
    const stage = new BattleStageViewModel(crops, new LobbyHomeViewModel(account, stages).startBattle(), (reward) =>
        wallet.settleBattle(reward),
    );
    stage.advanceTo(1200);
    assert.equal(stage.harvest(), true);
    assert.throws(
        () =>
            wallet.journal.transaction(() => {
                assert.equal(stage.settle().settlement, 'credited');
                assert.equal(stage.settle().settlement, 'credited');
                throw Error('aborted');
            }),
        /aborted/,
    );
    assert.equal(account.gold(), 50);
    assert.equal(stage.settle().settlement, 'credited');
    assert.equal(account.gold(), 80);
    assert.equal(stage.settle().settlement, 'credited');
    assert.equal(account.gold(), 80);
});

it('skips dense same-product receipts after losing both sequence slots without walking the full archive', () => {
    const disk = new Map<string, string>();
    const repeatable = parseLubanTable(TbShopItems, [{ ...shopRows[0], rules: [] }]).get(1001)!;
    const first = createAccount(disk);
    for (let i = 0; i < 100; i++) assert.equal(first.purchase(repeatable).status, 'purchased');
    first.wallet.journal.dispose();
    disk.delete('shop:account.action_sequence');
    disk.delete('shop:@backup/account.action_sequence');
    const resumed = createAccount(disk);
    let probes = 0;
    const get = disk.get.bind(disk);
    disk.get = (key) => {
        if (key.startsWith('shop:receipt/')) probes++;
        return get(key);
    };
    assert.equal(resumed.purchase(repeatable).status, 'purchased');
    assert.ok(probes <= 3);
    assert.equal(resumed.diamonds(), 2020);
    assert.equal(resumed.wallet.receipts.getReceipt('shop.order:101')?.productId, '1001');
});

it('does not charge, deliver or advance past an uncertain automatic order', () => {
    for (const state of ['pending', 'corrupt', 'after-collision']) {
        const disk = new Map<string, string>();
        const account = createAccount(disk);
        if (state === 'after-collision') {
            assert.equal(account.purchase(shop.get(1002)!, 1).status, 'purchased');
        }
        if (state !== 'corrupt') {
            account.wallet.receipts.prepareOrder({
                orderId: state === 'after-collision' ? 'shop.order:3' : 'shop.order:1',
                channel: 'shop.order',
                productId: '1002',
                payload: {
                    payment: { currency: 1, amount: 30 },
                    reward: { currency: 2, amount: 100 },
                    firstBonusApplied: true,
                },
            });
        } else disk.set('shop:receipt/account.wallet/shop.order%3A1', 'broken');
        const snapshot = new Map(disk);
        const balances = [account.gold(), account.diamonds()];
        const item = shop.get(state === 'after-collision' ? 1003 : 1002)!;
        assert.equal(account.purchase(item).status, 'pending-recovery');
        assert.equal(account.purchase(item).status, 'pending-recovery');
        assert.deepEqual(disk, snapshot);
        assert.deepEqual([account.gold(), account.diamonds()], balances);
    }
});

it('bounds probes of sparse fixed orders and can resume without reusing a receipt', () => {
    const account = createAccount();
    const repeatable = parseLubanTable(TbShopItems, [{ ...shopRows[0], rules: [] }]).get(1001)!;
    for (const id of [1, 5, 9, 13]) assert.equal(account.purchase(repeatable, id).status, 'purchased');
    assert.equal(account.purchase(repeatable).status, 'pending-recovery');
    assert.equal(account.diamonds(), 80);
    assert.equal(account.purchase(repeatable).status, 'purchased');
    assert.equal(account.diamonds(), 100);
    assert.equal(account.wallet.receipts.getReceipt('shop.order:14')?.productId, '1001');
});

it('publishes one coherent frame per ripening or harvest, without stale progress or round numbers', () => {
    const stage = new BattleStageViewModel(crops, { stageId: 1, runId: 1 }, () => 'credited');
    const scope = new Scope('stage');
    const seen: [boolean, number, string][] = [];
    effect(() => {
        seen.push([stage.canHarvest(), stage.progressRatio(), stage.basketCountText()]);
    }, scope);
    stage.advanceTo(600);
    stage.advanceTo(1200);
    stage.advanceTo(60000);
    assert.equal(stage.harvest(), true);
    stage.advanceTo(60600);
    assert.deepEqual(seen, [
        [false, 0, '0 颗'],
        [false, 0.5, '0 颗'],
        [true, 1, '0 颗'],
        [false, 0, '3 颗'],
        [false, 0.5, '3 颗'],
    ]);
    scope.dispose();
});

it('refreshes basket text only at mount and harvest across 240 foreground progress updates', () => {
    const stage = new BattleStageViewModel(crops, { stageId: 3, runId: 1 }, () => 'credited');
    const scope = new Scope('hud');
    let combined = 0;
    let basket = 0;
    const readBasket = () => {
        stage.basketCountText();
        stage.estimatedGoldText();
    };
    // 同一时钟下对照整组订阅与独立果篮订阅，计数与机器速度无关。
    effect(() => {
        stage.canHarvest();
        stage.statusText();
        stage.harvestButtonCaption();
        stage.progressCaption();
        stage.progressRatio();
        readBasket();
        combined++;
    }, scope);
    effect(() => {
        readBasket();
        basket++;
    }, scope);
    for (let frame = 1; frame <= 240; frame++) stage.advanceTo((frame / 120) * 1000);
    assert.equal(stage.harvest(), true);
    assert.ok(combined > 200);
    assert.equal(basket, 2);
    scope.dispose();
});

it('retains the submitted reward through a failed settlement and prevents further harvesting', () => {
    const attempts: number[] = [];
    const stage = new BattleStageViewModel(crops, { stageId: 1, runId: 1 }, (reward) => {
        attempts.push(reward.earnedGold);
        if (attempts.length === 1) throw Error('write failed');
        return 'credited';
    });
    stage.advanceTo(1200);
    stage.harvest();
    stage.advanceTo(2400);
    assert.throws(() => stage.settle(), /write failed/);
    assert.equal(stage.canHarvest(), false);
    assert.equal(stage.harvest(), false);
    assert.match(stage.statusText(), /结算/);
    const result = stage.settle();
    assert.equal(result.earnedGold, 30);
    stage.advanceTo(4800);
    assert.equal(stage.harvest(), false);
    assert.equal(stage.settle(), result);
    assert.deepEqual(attempts, [30, 30]);
});

it('does not repaint a shop item while its displayed quote, availability and limits are unchanged', () => {
    const account = createAccount();
    const vm = new LobbyShopViewModel(account, shop);
    const featured = vm.itemView(1002);
    const seen: string[] = [];
    const observer = effect(() => void seen.push(featured().rewardText));
    for (let i = 1; i <= 10; i++) account.settleBattleReward(i, 30);
    assert.deepEqual(seen, ['+100 钻石']);
    vm.buy(1002);
    assert.deepEqual(seen, ['+100 钻石', '+50 钻石']);
    observer.dispose();
});

it('derives bonus captions from Luban multipliers and stops advertising the bonus after purchase', () => {
    const offers = parseLubanTable(TbShopItems, [
        { ...shopRows[1], badge: '推荐', rules: [{ $type: 'RuleFirstBonus', multiplier: 3 }] },
    ]);
    const vm = new LobbyShopViewModel(createAccount(), offers);
    const featured = vm.itemView(1002);
    assert.equal(featured().rewardText, '+150 钻石');
    assert.match(featured().subtitle, /×3/);
    assert.match(featured().hintText, /×3/);
    assert.equal(vm.buy(1002).ok, true);
    assert.equal(featured().badgeText, '推荐');
    assert.doesNotMatch(featured().subtitle, /立享/);
    assert.equal(featured().rewardText, '+50 钻石');
});

it('keeps lobby entries aligned with the battle table and resolves every configured sprite key', () => {
    assert.deepEqual(
        stages.rows,
        crops.getDataList().map(({ stageId, name, growMs }) => ({ stageId, name, growMs })),
    );
    for (const row of crops.getDataList()) {
        assert.equal(resolveRipeTreeAsset(row.spriteKey).path, `textures/tree_ripe_${row.spriteKey}/spriteFrame`);
    }
    for (const row of shop.getDataList()) {
        assert.equal(resolveShopIconAsset(row.iconKey).path, `textures/icon_${row.iconKey}/spriteFrame`);
    }
    assert.equal(resolveShopIconAsset('__proto__'), LobbyAssets.iconGift);
    assert.equal(resolveRipeTreeAsset('constructor'), BattleAssets.treeRipePlum);
});
