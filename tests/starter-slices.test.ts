import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { StorageBackend } from '@forge/contracts';
import { TransactionalPersistStore, createStopwatch, parseLubanTable, Scope, SystemClockDriver } from '@forge/core';
import { TbCrops, TbShopItems } from '@code/shared/contracts/cfg/schema';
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
        assert.equal(account.diamonds(), 70);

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
        const stageVm = new BattleStageViewModel(cropsTable, homeVm.startBattle(1), (result) => {
            account.settleBattleReward(result.runId, result.earnedGold);
        });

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
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 100]);
        assert.equal(shop.buyPack(orderId).toast, '这笔兑换已到账');
        assert.equal(shop.buyPack().ok, false);
        assert.deepEqual([reopened.gold(), reopened.diamonds()], [20, 100]);
        assert.notEqual(first.reserveActionId(), reopened.reserveActionId());
    });

    it('ripens by foreground time at both 10 and 60 FPS and pauses in the background', async () => {
        const table = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
        for (const fps of [10, 60]) {
            let now = 0;
            const clock = new SystemClockDriver(false, () => now);
            const scope = new Scope('stage');
            const elapsed = createStopwatch(clock, scope);
            const stage = new BattleStageViewModel(table, { stageId: 1, runId: 1 }, () => {});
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
