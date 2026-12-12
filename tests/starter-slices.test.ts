import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { StorageBackend } from '@forge/contracts';
import {
    TransactionalPersistStore,
    createStopwatch,
    effect,
    parseLubanTable,
    Scope,
    SystemClockDriver,
    writeDualSlot,
    computeChecksum,
} from '@forge/core';
import {
    CurrencyId,
    LimitCycle,
    ShopCardStyle,
    ShopItem,
    ShopShelf,
    TbCrops,
    TbShopItems,
} from '@code/shared/contracts/cfg/schema';
import { WalletLedger } from '../assets/code/shared/wallet/WalletLedger';
import { AccountStore, dailyFreeOrderId } from '../assets/code/lobby/account/AccountStore';
import { LobbyHomeViewModel } from '../assets/code/lobby/home/LobbyHomeViewModel';
import { LobbyShopViewModel } from '../assets/code/lobby/shop/LobbyShopViewModel';
import { BattleStageViewModel } from '../assets/code/battle/stage/BattleStageViewModel';

function createMemoryStorage(): StorageBackend {
    const map = new Map<string, string>();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => void map.set(key, value),
        removeItem: (key) => void map.delete(key),
    };
}

const loadLubanJson = async (relPath: string): Promise<unknown> =>
    JSON.parse(await readFile(resolve(process.cwd(), relPath), 'utf8'));

const loadShopTable = async () =>
    parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));

const loadCropsTable = async () => parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));

function makePackItem(overrides: { id?: number; costGold?: number; rewardDiamonds?: number; bonus?: number } = {}) {
    return new ShopItem({
        id: overrides.id ?? 2001,
        title: '星辉钻石袋',
        subtitle: '测试礼包',
        badge: '首购双倍',
        shelf: ShopShelf.FEATURED,
        cardStyle: ShopCardStyle.FEATURED_BANNER,
        sort: 10,
        iconKey: 'diamond',
        payment: { $type: 'PayCurrency', currency: CurrencyId.GOLD, amount: overrides.costGold ?? 30 },
        reward: { currency: CurrencyId.DIAMOND, amount: overrides.rewardDiamonds ?? 50 },
        rules: overrides.bonus === 0 ? [] : [{ $type: 'RuleFirstBonus', multiplier: overrides.bonus ?? 2 }],
    });
}

it('keeps the paid quote across price changes and grants the first bonus only on a successful first purchase', () => {
    const disk = createMemoryStorage();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'quotes:'));
    const pack = makePackItem({ id: 2001, costGold: 30, rewardDiamonds: 50 });

    assert.equal(account.purchase(makePackItem({ id: 2001, costGold: 51 }), 1).status, 'insufficient-currency');
    assert.equal(account.inspectGoods(pack).effectiveReward.amount, 100);
    assert.deepEqual(account.purchase(pack, 1), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 100 },
    });
    const resumed = new AccountStore(TransactionalPersistStore.open({ ...disk }, 'quotes:'));
    const newPrice = makePackItem({ id: 2001, costGold: 45, rewardDiamonds: 25 });
    assert.deepEqual(resumed.purchase(newPrice, 1), {
        status: 'already-purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 100 },
    });
    assert.throws(() => resumed.purchase(makePackItem({ id: 2002, costGold: 45, rewardDiamonds: 25 }), 1), {
        code: 'FORGE_RECEIPT_CONFLICT',
    });
    resumed.settleBattleReward(7, 30);
    assert.deepEqual(resumed.purchase(newPrice, 2), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 25 },
    });
    assert.deepEqual([resumed.gold(), resumed.diamonds()], [5, 125]);
});

it('caches daily free eligibility per save and day with zero additional reads during unrelated wallet changes', async () => {
    const disk = createMemoryStorage();
    let reads = 0;
    let day = '2026-12-01';
    const counted = {
        ...disk,
        getItem(key: string) {
            if (key.includes('shop.free')) reads++;
            return disk.getItem(key);
        },
    };
    const shopTable = await loadShopTable();
    const freeGoods = shopTable.getDataList().find((row) => row.shelf === ShopShelf.DAILY)!;
    const account = new AccountStore(TransactionalPersistStore.open(counted, 'A:'), () => day);
    assert.equal(account.hasClaimableFreeGoods(shopTable), true);
    assert.ok(reads > 0);
    assert.equal(account.purchase(freeGoods).status, 'purchased');
    assert.equal(account.hasClaimableFreeGoods(shopTable), false);
    day = '2026-12-02';
    assert.equal(account.hasClaimableFreeGoods(shopTable), true);
    assert.equal(account.purchase(freeGoods).status, 'purchased');
    day = '2026-12-01';
    assert.equal(account.hasClaimableFreeGoods(shopTable), false);
    reads = 0;
    account.settleBattleReward(101, 30);
    assert.equal(account.hasClaimableFreeGoods(shopTable), false);
    assert.equal(reads, 0);
    const other = new AccountStore(TransactionalPersistStore.open(counted, 'B:'), () => day);
    assert.equal(other.hasClaimableFreeGoods(shopTable), true);
    assert.ok(reads > 0);
});

it('keeps the shop and unrelated purchases usable when just today’s free grant has an ambiguous archive', async () => {
    const shopTable = await loadShopTable();
    const freeGoods = shopTable.getDataList().find((row) => row.shelf === ShopShelf.DAILY)!;
    const featuredGoods = shopTable.getDataList().find((row) => row.shelf === ShopShelf.FEATURED)!;
    const day = '2026-12-08',
        orderId = dailyFreeOrderId(freeGoods.id, day),
        disk = createMemoryStorage();
    const id = 'receipt.account.wallet.' + encodeURIComponent(orderId);
    const payload = { today: day, reward: { currency: freeGoods.reward.currency, amount: freeGoods.reward.amount } };
    const foreign = {
        orderId: 'wallet.' + orderId,
        seq: 1,
        channel: 'shop.free',
        productId: String(freeGoods.id),
        payload,
        status: 'committed',
        createdAtMs: 1,
        committedAtMs: 1,
        checksum: computeChecksum(`shop.free|${freeGoods.id}|${JSON.stringify(payload)}`),
    };
    writeDualSlot(
        disk,
        'save:',
        { id, version: 1, defaultValue: () => foreign, validate: (v): v is typeof foreign => !!v },
        foreign,
        1,
    );
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'save:'), () => day);
    const vm = new LobbyShopViewModel(account, shopTable);
    const freeSig = vm.itemView(freeGoods.id);
    assert.equal(account.hasClaimableFreeGoods(shopTable), false);
    assert.equal(freeSig().status, 'pending-recovery');
    assert.match(freeSig().actionLabel, /查询到账状态/);
    const seen: string[] = [];
    const observer = effect(() => void seen.push(freeSig().status));
    assert.match(vm.buy(freeGoods.id).toast, /待核对/);
    assert.equal(vm.buy(featuredGoods.id, 1).ok, true);
    assert.deepEqual([account.gold(), account.diamonds()], [20, 100]);
    account.wallet.receipts.reconcileLegacyOrder(
        {
            orderId,
            channel: 'shop.free',
            productId: String(freeGoods.id),
            payload,
            applyState: (s) => ({ ...s, diamonds: s.diamonds + freeGoods.reward.amount }),
        },
        { ledgerId: 'account.wallet', orderId, delivery: 'not-granted' },
    );
    assert.equal(freeSig().actionLabel, '今日已领');
    assert.equal(new AccountStore(account.wallet, () => day).inspectGoods(freeGoods).status, 'sold-out');
    assert.match(vm.buy(freeGoods.id).toast, /已用完/);
    assert.equal(account.diamonds(), 120);
    assert.deepEqual(seen, ['pending-recovery', 'sold-out']);
    observer.dispose();
});

describe('Data-Driven Starter Slices with Polymorphic Luban Tables', () => {
    it('drives multi-style shop offers, reverse exchange, daily/lifetime limits, and chain unlock from TbShopItems', async () => {
        const disk = createMemoryStorage();
        let day = '2026-12-02';
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'test:'), () => day);
        const shopTable = await loadShopTable();
        const shopVm = new LobbyShopViewModel(account, shopTable);

        assert.equal(shopVm.items.length, 4);
        const [dailyFree, featuredPack, goldCrate, secretChest] = shopVm.items;
        assert.deepEqual(
            [dailyFree.cardStyle, featuredPack.cardStyle, goldCrate.cardStyle, secretChest.cardStyle],
            [
                ShopCardStyle.FREE_BAR,
                ShopCardStyle.FEATURED_BANNER,
                ShopCardStyle.STANDARD_CARD,
                ShopCardStyle.STANDARD_CARD,
            ],
        );

        assert.deepEqual([account.gold(), account.diamonds()], [50, 0]);
        assert.equal(shopVm.hasClaimableFree(), true);
        assert.equal(shopVm.itemView(secretChest.id)().locked, true);
        assert.equal(shopVm.buy(secretChest.id).ok, false);

        assert.equal(shopVm.buy(dailyFree.id).ok, true);
        assert.equal(account.diamonds(), 20);
        assert.equal(shopVm.hasClaimableFree(), false);
        assert.equal(shopVm.buy(dailyFree.id).ok, false);

        assert.equal(shopVm.itemView(featuredPack.id)().isFirstBonusActive, true);
        assert.equal(shopVm.buy(featuredPack.id).ok, true);
        assert.deepEqual([account.gold(), account.diamonds()], [20, 120]);
        assert.equal(shopVm.itemView(featuredPack.id)().isFirstBonusActive, false);
        assert.equal(shopVm.itemView(secretChest.id)().locked, false);

        assert.equal(shopVm.buy(goldCrate.id).ok, true);
        assert.deepEqual([account.gold(), account.diamonds()], [140, 80]);
        assert.match(shopVm.itemView(goldCrate.id)().hintText, /2\/3/);

        assert.equal(shopVm.buy(secretChest.id).ok, true);
        assert.deepEqual([account.gold(), account.diamonds()], [80, 230]);
        assert.equal(shopVm.itemView(secretChest.id)().soldOut, true);
        assert.equal(shopVm.buy(secretChest.id).ok, false);

        day = '2026-12-03';
        assert.equal(shopVm.hasClaimableFree(), true);
        assert.equal(shopVm.buy(dailyFree.id).ok, true);
        assert.match(shopVm.itemView(goldCrate.id)().hintText, /3\/3/);
        assert.equal(shopVm.itemView(secretChest.id)().soldOut, true);

        day = '2026-12-02';
        assert.equal(shopVm.hasClaimableFree(), false);
        assert.equal(shopVm.buy(dailyFree.id).ok, false);
    });

    it('resolves multi-stage OrchardSimSession crops by stageId and exposes growth progress', async () => {
        const disk = createMemoryStorage();
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        const homeVm = new LobbyHomeViewModel(account);
        const cropsTable = await loadCropsTable();

        const stage1 = new BattleStageViewModel(cropsTable, homeVm.startBattle(1), (r) =>
            account.wallet.settleBattle(r),
        );
        assert.equal(stage1.crop.name, '青梅');
        assert.equal(stage1.canHarvest(), false);
        assert.equal(stage1.progressRatio(), 0);
        stage1.advanceTo(600);
        assert.ok(stage1.progressRatio() > 0.4 && stage1.progressRatio() < 0.6);
        assert.equal(stage1.harvest(), false);
        stage1.advanceTo(1500);
        assert.equal(stage1.progressRatio(), 1);
        assert.equal(stage1.canHarvest(), true);
        assert.equal(stage1.harvest(), true);

        const result1 = stage1.settle();
        assert.deepEqual([result1.harvestedFruit, result1.earnedGold, account.gold()], [3, 30, 80]);
        assert.deepEqual([homeVm.goldText(), homeVm.diamondsText()], ['80', '0']);
        assert.equal(stage1.settle(), result1);

        homeVm.selectStage(2);
        assert.equal(homeVm.selectedStageId(), 2);
        const stage2 = new BattleStageViewModel(cropsTable, homeVm.startBattle(), (r) =>
            account.wallet.settleBattle(r),
        );
        assert.equal(stage2.crop.name, '蜜桃');
        stage2.advanceTo(1700);
        assert.equal(stage2.harvest(), true);
        const result2 = stage2.settle();
        assert.deepEqual([result2.harvestedFruit, result2.earnedGold, account.gold()], [4, 60, 140]);

        const reopened = new LobbyHomeViewModel(new AccountStore(TransactionalPersistStore.open(disk, 'test:')));
        assert.equal(account.settleBattleReward(result1.runId, result1.earnedGold), false);
        assert.deepEqual([reopened.goldText(), reopened.diamondsText()], ['140', '0']);
        assert.notEqual(reopened.startBattle(1).runId, result2.runId);
    });

    it('distinguishes new purchases after restarting from retries of the same order', async () => {
        const disk = createMemoryStorage();
        const table = await loadShopTable();
        const featured = table.getDataList().find((row) => row.shelf === ShopShelf.FEATURED)!;
        const first = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        first.settleBattleReward(first.reserveActionId(), 30);
        const orderId = first.reserveActionId();
        assert.equal(new LobbyShopViewModel(first, table).buy(featured.id, orderId).ok, true);
        const reopened = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        const shop = new LobbyShopViewModel(reopened, table);
        assert.equal(shop.buy(featured.id).ok, true);
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 150]);
        assert.equal(shop.buy(featured.id, orderId).toast, '这笔兑换已到账');
        assert.equal(shop.buy(featured.id).ok, false);
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 150]);
        assert.notEqual(first.reserveActionId(), reopened.reserveActionId());
    });

    it('ripens by foreground time at both 10 and 60 FPS and pauses in the background', async () => {
        const table = await loadCropsTable();
        for (const fps of [10, 60]) {
            let now = 0;
            const clock = new SystemClockDriver(false, () => now),
                scope = new Scope('stage'),
                elapsed = createStopwatch(clock, scope);
            const stage = new BattleStageViewModel(table, { stageId: 1, runId: 1 }, () => 'no-reward');
            for (let f = 1; f <= fps; f++) {
                now = (f * 1000) / fps;
                stage.advanceTo(elapsed());
            }
            clock.setBackground(true);
            now += 30000;
            clock.setBackground(false);
            stage.advanceTo(elapsed());
            assert.equal(stage.canHarvest(), false);
            for (let f = 1; f <= fps; f++) {
                now = 31000 + (f * 1000) / fps;
                stage.advanceTo(elapsed());
            }
            assert.equal(stage.canHarvest(), true);
            scope.dispose();
        }
    });
});

it('persists an ambiguous harvest across restarts and reconciles the original reward exactly once', async () => {
    const crops = await loadCropsTable();
    for (const delivery of ['already-granted', 'not-granted'] as const) {
        const disk = createMemoryStorage(),
            orderId = 'battle:42';
        const foreign = {
            orderId: 'wallet.' + orderId,
            channel: 'battle',
            productId: 'stage_clear',
            payload: 30,
            status: 'committed',
            seq: 1,
            createdAtMs: 1,
            checksum: 'old',
        };
        const archive = 'receipt.account.wallet.' + encodeURIComponent(orderId);
        writeDualSlot(
            disk,
            's:',
            { id: archive, version: 1, defaultValue: () => foreign, validate: (v): v is typeof foreign => !!v },
            foreign,
            1,
        );
        const open = () => new WalletLedger(TransactionalPersistStore.open({ ...disk }, 's:'));
        const wallet = open(),
            vm = new BattleStageViewModel(crops, { stageId: 1, runId: 42 }, (reward) => wallet.settleBattle(reward));
        vm.advanceTo(1500);
        vm.harvest();
        const original = { runId: 42, harvestedFruit: 3, earnedGold: 30 };
        assert.deepEqual(vm.settle(), { ...original, settlement: 'pending-recovery' });
        assert.equal(wallet.gold(), 50);
        assert.equal(
            wallet.journal.transaction(() => wallet.settleBattle(original)),
            'pending-recovery',
        );
        assert.throws(() => wallet.settleBattle({ ...original, earnedGold: 99 }), { code: 'FORGE_RECEIPT_CONFLICT' });
        assert.equal(wallet.settleBattle({ ...original, runId: 43 }), 'credited');
        wallet.journal.dispose();

        const resumed = open();
        assert.deepEqual(resumed.listPendingBattles(), [original]);
        assert.equal(resumed.gold(), 80);
        const evidence = { ledgerId: 'account.wallet', orderId, delivery };
        assert.throws(() => resumed.reconcileBattleReward({ ...evidence, ledgerId: 'another' }), {
            code: 'FORGE_RECEIPT_CONFLICT',
        });
        assert.deepEqual(resumed.listPendingBattles(), [original]);
        assert.equal(
            resumed.reconcileBattleReward(evidence),
            delivery === 'already-granted' ? 'already-credited' : 'credited',
        );
        const durable = open();
        assert.deepEqual(durable.listPendingBattles(), []);
        assert.equal(durable.reconcileBattleReward(evidence), 'already-credited');
        assert.equal(durable.settleBattle(original), 'already-credited');
        assert.equal(durable.gold(), delivery === 'already-granted' ? 80 : 110);
        assert.equal(durable.receipts.getReceipt(orderId)?.payload, 30);
    }
});

it('isolates a damaged lifetime-count marker and restores it from a matching paid receipt without issuing another bonus', async () => {
    const disk = createMemoryStorage();
    const open = () => new AccountStore(TransactionalPersistStore.open({ ...disk }, 's:'));
    const table = parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));
    const featured = table.getDataList().find((row) => row.shelf === ShopShelf.FEATURED)!;
    const other = makePackItem({ id: 9999, costGold: 30, rewardDiamonds: 50 });

    const first = open();
    assert.deepEqual(first.purchase(featured, 1), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 100 },
    });
    first.settleBattleReward(12, 100);

    const marker = 'shop.count.life/' + featured.id;
    disk.setItem('s:' + marker, 'damaged');
    assert.equal(open().inspectGoods(featured).effectiveReward.amount, 50);

    disk.setItem('s:@backup/' + encodeURIComponent(marker), 'damaged');
    const resumed = open();
    const vm = new LobbyShopViewModel(resumed, table);
    assert.equal(resumed.inspectGoods(featured).status, 'pending-recovery');
    assert.equal(vm.itemView(featured.id)().interactable, false);
    assert.match(vm.itemView(featured.id)().hintText, /待核对/);
    assert.deepEqual(resumed.purchase(featured, 2), { status: 'pending-recovery' });
    assert.deepEqual([resumed.gold(), resumed.diamonds()], [120, 100]);

    // Unrelated goods remain fully purchasable
    assert.equal(resumed.purchase(other, 3).status, 'purchased');

    // Replaying the matching committed receipt self-heals the marker
    assert.deepEqual(resumed.purchase(featured, 1), {
        status: 'already-purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 100 },
    });
    assert.equal(vm.itemView(featured.id)().interactable, true);
    assert.deepEqual(resumed.purchase(featured, 2), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 50 },
    });
    assert.deepEqual([open().gold(), open().diamonds()], [60, 250]);
});

it('refuses to reuse action IDs when both sequence slots are unreadable', () => {
    const disk = createMemoryStorage();
    const wallet = new WalletLedger(TransactionalPersistStore.open(disk, 's:'));
    assert.equal(wallet.reserveActionId(), 1);
    disk.setItem('s:account.action_sequence', 'damaged');
    disk.setItem('s:@backup/account.action_sequence', 'damaged');
    assert.throws(() => wallet.reserveActionId(), { code: 'FORGE_STORAGE_CORRUPT' });
});

it('replays a pre-bonus legacy order at its original quote while preserving the first post-upgrade bonus', () => {
    const disk = createMemoryStorage();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    const item = makePackItem({ id: 2001, costGold: 10, rewardDiamonds: 25 });
    account.wallet.receipts.commitOrder({
        orderId: 'shop.order:1',
        channel: 'shop.order',
        productId: String(item.id),
        payload: {
            payment: { currency: CurrencyId.GOLD, amount: 10 },
            reward: { currency: CurrencyId.DIAMOND, amount: 25 },
        },
        applyState: (state) => ({ gold: state.gold - 10, diamonds: state.diamonds + 25 }),
    });
    assert.deepEqual(account.purchase(item, 1), {
        status: 'already-purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 25 },
    });
    assert.equal(account.inspectGoods(item).effectiveReward.amount, 50);
    assert.deepEqual(account.purchase(item, 2), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 50 },
    });
    assert.deepEqual([account.gold(), account.diamonds()], [30, 75]);
});

it('keeps a harvested battle retryable until its settlement is durable', async () => {
    const disk = createMemoryStorage();
    let full = true;
    const backend = {
        ...disk,
        setItem(key: string, value: string) {
            if (full && key.endsWith('@wal')) throw Error('no space for commit');
            disk.setItem(key, value);
        },
    };
    const wallet = new WalletLedger(TransactionalPersistStore.open(backend, 's:'));
    const crops = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
    const stage = new BattleStageViewModel(crops, { stageId: 1, runId: 7 }, (reward) => wallet.settleBattle(reward));
    stage.advanceTo(1500);
    stage.harvest();
    assert.throws(() => stage.settle(), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    assert.equal(wallet.gold(), 50);
    full = false;
    assert.deepEqual(stage.settle(), { runId: 7, harvestedFruit: 3, earnedGold: 30, settlement: 'credited' });
    assert.equal(stage.settle().settlement, 'credited');
    assert.equal(wallet.gold(), 80);
});

it('enforces daily limit cycle exhaustively without leaking across different goods', () => {
    const account = new AccountStore(TransactionalPersistStore.open(createMemoryStorage(), 'lim:'), () => '2026-12-09');
    account.settleBattleReward(1, 500);
    const limited = new ShopItem({
        ...makePackItem({ id: 3001, costGold: 10, rewardDiamonds: 10, bonus: 0 }),
        payment: { $type: 'PayCurrency', currency: CurrencyId.GOLD, amount: 10 },
        reward: { currency: CurrencyId.DIAMOND, amount: 10 },
        rules: [{ $type: 'RuleLimit', cycle: LimitCycle.DAILY, maxCount: 2 }],
    });
    assert.equal(account.purchase(limited).status, 'purchased');
    assert.equal(account.purchase(limited).status, 'purchased');
    assert.deepEqual(account.purchase(limited), { status: 'limit-reached', cycle: LimitCycle.DAILY });
});
