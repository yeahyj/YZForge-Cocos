import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { StorageBackend } from '@forge/contracts';
import { parseLubanTable } from '@forge/core';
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
        const account = new AccountStore(disk, undefined, () => day);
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
    });

    it('runs deterministic OrchardSimSession via Luban TbCrops and settles reward into LobbyHomeViewModel', async () => {
        const disk = createMemoryStorage();
        const account = new AccountStore(disk);
        const homeVm = new LobbyHomeViewModel(account);
        const cropsTable = parseLubanTable(TbCrops, await loadLubanJson('assets/res/battle/config/crops.json'));
        const stageVm = new BattleStageViewModel(cropsTable, 1);

        assert.equal(stageVm.canHarvest(), false);
        assert.equal(stageVm.harvest(), false);

        // Advance simulation past travel (1.0s) and plum growMs (1.2s)
        stageVm.tick(1.5);
        assert.equal(stageVm.canHarvest(), true);
        assert.equal(stageVm.harvest(), true);

        const result = stageVm.buildResult();
        assert.equal(result.harvestedFruit, 3);
        assert.equal(result.earnedGold, 30);

        const toast = homeVm.applyBattleResult(result);
        assert.ok(toast && toast.includes('+30'));
        assert.equal(account.gold(), 80);
        assert.equal(homeVm.walletSummary(), '金币: 80   钻石: 0');
    });
});
