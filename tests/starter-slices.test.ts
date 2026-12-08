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
import { TbCrops, TbShopItems } from '@code/shared/contracts/cfg/schema';
import { WalletLedger } from '../assets/code/shared/wallet/WalletLedger';
import { AccountStore } from '../assets/code/lobby/account/AccountStore';
import { LobbyHomeViewModel } from '../assets/code/lobby/home/LobbyHomeViewModel';
import { LobbyShopViewModel } from '../assets/code/lobby/shop/LobbyShopViewModel';
import { BattleStageViewModel } from '../assets/code/battle/stage/BattleStageViewModel';

function createMemoryStorage(): StorageBackend {
    const map = new Map<string, string>();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => {
            map.set(key, value);
        },
        removeItem: (key) => {
            map.delete(key);
        },
    };
}

async function loadLubanJson(relPath: string): Promise<unknown> {
    return JSON.parse(await readFile(resolve(process.cwd(), relPath), 'utf8'));
}

it('keeps the paid quote across price changes and grants the bonus only on a successful first purchase', () => {
    const disk = createMemoryStorage();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'quotes:'));
    const pack = { id: 'pouch', costGold: 30, rewardDiamonds: 50 };
    assert.equal(account.buy(1, { ...pack, costGold: 51 }).status, 'insufficient-gold');
    assert.equal(account.rewardFor(pack), 100);
    assert.deepEqual(account.buy(1, pack), { status: 'purchased', rewardDiamonds: 100 });
    const resumed = new AccountStore(TransactionalPersistStore.open({ ...disk }, 'quotes:'));
    const newPrice = { ...pack, costGold: 45, rewardDiamonds: 25 };
    assert.deepEqual(resumed.buy(1, newPrice), { status: 'already-purchased', rewardDiamonds: 100 });
    assert.throws(() => resumed.buy(1, { ...newPrice, id: 'other' }), { code: 'FORGE_RECEIPT_CONFLICT' });
    resumed.settleBattleReward(7, 30);
    assert.deepEqual(resumed.buy(2, newPrice), { status: 'purchased', rewardDiamonds: 25 });
    assert.deepEqual([resumed.gold(), resumed.diamonds()], [5, 125]);
});

it('caches daily eligibility per save and day with zero additional reads during unrelated wallet changes', () => {
    const disk = createMemoryStorage();
    let reads = 0,
        day = 'A';
    const counted = {
        ...disk,
        getItem(key: string) {
            if (key.includes('daily_free')) reads++;
            return disk.getItem(key);
        },
    };
    const account = new AccountStore(TransactionalPersistStore.open(counted, 'A:'), () => day);
    assert.ok(account.canClaimDailyFree());
    assert.ok(reads > 0);
    account.claimDailyFree(10);
    day = 'B';
    assert.ok(account.canClaimDailyFree());
    account.claimDailyFree(10);
    day = 'A';
    assert.equal(account.canClaimDailyFree(), false);
    reads = 0;
    account.settleBattleReward(101, 30);
    assert.equal(account.canClaimDailyFree(), false);
    assert.equal(reads, 0);
    const other = new AccountStore(TransactionalPersistStore.open(counted, 'B:'), () => day);
    assert.ok(other.canClaimDailyFree());
    assert.ok(reads > 0);
});

it('keeps the shop and unrelated purchases usable when just today’s old grant has an ambiguous archive', async () => {
    const day = '2026-12-08',
        orderId = 'daily_free:' + day,
        disk = createMemoryStorage();
    const id = 'receipt.account.wallet.' + encodeURIComponent(orderId);
    const foreign = {
        orderId: 'wallet.' + orderId,
        seq: 1,
        channel: 'shop.free',
        productId: 'daily_free',
        payload: { today: day, rewardDiamonds: 20 },
        status: 'committed',
        createdAtMs: 1,
        committedAtMs: 1,
        checksum: computeChecksum('shop.free|daily_free|' + JSON.stringify({ today: day, rewardDiamonds: 20 })),
    };
    writeDualSlot(
        disk,
        'save:',
        { id, version: 1, defaultValue: () => foreign, validate: (v): v is typeof foreign => !!v },
        foreign,
        1,
    );
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'save:'), () => day);
    const table = parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));
    const vm = new LobbyShopViewModel(account, table);
    assert.equal(vm.canClaimFree(), false);
    assert.match(vm.freeButtonCaption(), /查询到账状态/);
    const seen: string[] = [];
    const observer = effect(() => {
        seen.push(vm.dailyStatus());
    });
    assert.match(vm.claimFree().toast, /待核对/);
    assert.equal(vm.buyPack(1).ok, true);
    assert.deepEqual([account.gold(), account.diamonds()], [20, 100]);
    account.wallet.receipts.reconcileLegacyOrder(
        {
            orderId,
            channel: 'shop.free',
            productId: 'daily_free',
            payload: foreign.payload,
            applyState: (s) => ({ ...s, diamonds: s.diamonds + 20 }),
        },
        { ledgerId: 'account.wallet', orderId, delivery: 'not-granted' },
    );
    assert.match(vm.freeButtonCaption(), /今日已领/);
    assert.equal(new AccountStore(account.wallet, () => day).dailyFreeStatus(), 'claimed');
    assert.match(vm.claimFree().toast, /已领取/);
    assert.equal(account.diamonds(), 120);
    assert.deepEqual(seen, ['pending-recovery', 'claimed']);
    observer.dispose();
});

describe('Starter Template Slices with Luban Tables (Store -> ViewModel -> Simulation)', () => {
    it('drives LobbyShopViewModel daily free claim and gold exchange atomically via TbShopItems', async () => {
        const disk = createMemoryStorage();
        let day = '2026-12-02';
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'test:'), () => day);
        const shopTable = parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));
        const shopVm = new LobbyShopViewModel(account, shopTable);

        assert.equal(account.gold(), 50);
        assert.equal(account.diamonds(), 0);
        assert.equal(shopVm.canClaimFree(), true);

        const claim1 = shopVm.claimFree();
        assert.equal(claim1.ok, true);
        assert.equal(account.diamonds(), 20);
        assert.equal(shopVm.canClaimFree(), false);

        const claimDup = shopVm.claimFree();
        assert.equal(claimDup.ok, false);
        assert.equal(account.diamonds(), 20);

        assert.equal(shopVm.canBuyPack(), true);
        const buy1 = shopVm.buyPack();
        assert.equal(buy1.ok, true);
        assert.equal(account.gold(), 20);
        assert.equal(account.diamonds(), 120);

        assert.equal(shopVm.canBuyPack(), false);
        const buy2 = shopVm.buyPack();
        assert.equal(buy2.ok, false);
        assert.equal(account.gold(), 20);

        day = '2026-12-03';
        assert.equal(account.canClaimDailyFree(), true);
        assert.equal(shopVm.claimFree().ok, true);
        day = '2026-12-02';
        assert.equal(account.canClaimDailyFree(), false);
        assert.equal(shopVm.claimFree().ok, false);
    });

    it('runs deterministic OrchardSimSession via Luban TbCrops and settles independently of the launching page', async () => {
        const disk = createMemoryStorage();
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        const homeVm = new LobbyHomeViewModel(account);
        const cropsTable = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
        const stageVm = new BattleStageViewModel(cropsTable, homeVm.startBattle(1), (reward) =>
            account.wallet.settleBattle(reward),
        );

        assert.equal(stageVm.canHarvest(), false);
        assert.equal(stageVm.harvest(), false);

        // Advance simulation past travel (1.0s) and plum growMs (1.2s)
        stageVm.advanceTo(1500);
        assert.equal(stageVm.canHarvest(), true);
        assert.equal(stageVm.harvest(), true);

        const result = stageVm.settle();
        assert.equal(result.harvestedFruit, 3);
        assert.equal(result.earnedGold, 30);

        assert.equal(account.gold(), 80);
        assert.equal(homeVm.walletSummary(), '金币: 80   钻石: 0');
        assert.equal(stageVm.settle(), result);
        const reopened = new LobbyHomeViewModel(new AccountStore(TransactionalPersistStore.open(disk, 'test:')));
        assert.equal(account.settleBattleReward(result.runId, result.earnedGold), false);
        assert.equal(reopened.walletSummary(), '金币: 80   钻石: 0');
        assert.notEqual(reopened.startBattle(1).runId, result.runId);
    });

    it('distinguishes new purchases after restarting from retries of the same order', async () => {
        const disk = createMemoryStorage();
        const table = parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));
        const first = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        first.settleBattleReward(first.reserveActionId(), 30);
        const orderId = first.reserveActionId();
        assert.equal(new LobbyShopViewModel(first, table).buyPack(orderId).ok, true);
        const reopened = new AccountStore(TransactionalPersistStore.open(disk, 'test:'));
        const shop = new LobbyShopViewModel(reopened, table);
        assert.equal(shop.buyPack().ok, true);
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 150]);
        assert.equal(shop.buyPack(orderId).toast, '这笔兑换已到账');
        assert.equal(shop.buyPack().ok, false);
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 150]);
        assert.notEqual(first.reserveActionId(), reopened.reserveActionId());
    });

    it('ripens by foreground time at both 10 and 60 FPS and pauses in the background', async () => {
        const table = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
        for (const fps of [10, 60]) {
            let now = 0;
            const clock = new SystemClockDriver(false, () => now);
            const scope = new Scope('stage');
            const elapsed = createStopwatch(clock, scope);
            const stage = new BattleStageViewModel(table, { stageId: 1, runId: 1 }, () => 'no-reward');
            for (let frame = 1; frame <= fps; frame++) {
                now = (frame * 1000) / fps;
                stage.advanceTo(elapsed());
            }
            clock.setBackground(true);
            now += 30000;
            clock.setBackground(false);
            stage.advanceTo(elapsed());
            assert.equal(stage.canHarvest(), false);
            for (let frame = 1; frame <= fps; frame++) {
                now = 31000 + (frame * 1000) / fps;
                stage.advanceTo(elapsed());
            }
            assert.equal(stage.canHarvest(), true);
            scope.dispose();
        }
    });
});

it('persists an ambiguous harvest across restarts and reconciles the original reward exactly once', async () => {
    const crops = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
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

it('isolates a damaged first-purchase marker and restores it from a matching paid receipt without issuing another bonus', async () => {
    const disk = createMemoryStorage();
    const open = () => new AccountStore(TransactionalPersistStore.open({ ...disk }, 's:'));
    const table = parseLubanTable(TbShopItems, await loadLubanJson('assets/res/lobby/config/shop-items.json'));
    const item = { id: 'gem_pouch', costGold: 30, rewardDiamonds: 50 };
    const first = open();
    assert.deepEqual(first.buy(1, item), { status: 'purchased', rewardDiamonds: 100 });
    first.settleBattleReward(12, 100);
    const marker = 'shop.first-purchase/' + item.id;
    disk.setItem('s:' + marker, 'damaged');
    assert.equal(open().rewardFor(item), 50);
    disk.setItem('s:@backup/' + encodeURIComponent(marker), 'damaged');
    const resumed = open(),
        vm = new LobbyShopViewModel(resumed, table);
    assert.equal(resumed.rewardFor(item), 'pending-recovery');
    assert.equal(vm.canBuyPack(), false);
    assert.match(vm.packButtonCaption(), /待核对/);
    assert.deepEqual(resumed.buy(2, item), { status: 'pending-recovery' });
    assert.deepEqual([resumed.gold(), resumed.diamonds()], [120, 100]);
    assert.equal(resumed.buy(3, { ...item, id: 'another' }).status, 'purchased');
    assert.deepEqual(resumed.buy(1, item), { status: 'already-purchased', rewardDiamonds: 100 });
    assert.equal(vm.canBuyPack(), true);
    assert.deepEqual(resumed.buy(2, item), { status: 'purchased', rewardDiamonds: 50 });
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

it('replays a pre-bonus purchase at its original price while preserving the first post-upgrade bonus', () => {
    const disk = createMemoryStorage();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    const item = { id: 'pouch', costGold: 10, rewardDiamonds: 25 };
    account.wallet.receipts.commitOrder({
        orderId: 'shop.gold:1',
        channel: 'shop.gold',
        productId: item.id,
        payload: { costGold: 10, rewardDiamonds: 25 },
        applyState: (state) => ({ gold: state.gold - 10, diamonds: state.diamonds + 25 }),
    });
    assert.deepEqual(account.buy(1, item), { status: 'already-purchased', rewardDiamonds: 25 });
    assert.equal(account.rewardFor(item), 50);
    assert.deepEqual(account.buy(2, item), { status: 'purchased', rewardDiamonds: 50 });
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
