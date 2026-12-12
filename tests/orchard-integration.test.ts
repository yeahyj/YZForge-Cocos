import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { TransactionalPersistStore, writeDualSlot, ForgeError, parseLubanTable, requireLubanRow } from '@forge/core';
import { CurrencyId, LimitCycle, ShopItem, Tables, TbShopItems } from '@code/shared/contracts/cfg/schema';
import { AccountStore } from '../assets/code/lobby/account/AccountStore';
import { memory } from './helpers/ledger-memory.ts';
import { prefabTree } from '../tools/forge/prefab-graph.mjs';
import { discoverViews } from '../tools/forge/prefab-bindings.mjs';
import { readViewComponents } from '../tools/forge/view-components.mjs';
import { createSourceWorkspace } from '../tools/forge/module-resolution.mjs';
it('rejects duplicated battle run IDs even in checksummed JSON', () => {
    const { disk } = memory();
    const put = (id: string, value: unknown) => {
        const key = { id, version: 1, defaultValue: () => value, validate: (_v: unknown): _v is unknown => true };
        writeDualSlot(disk, 'bad:', key, value, 2);
    };
    const reward = { runId: 42, harvestedFruit: 3, earnedGold: 30 };
    put('battle.pending-rewards', [reward, { ...reward, earnedGold: 99 }]);
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'bad:'));
    assert.throws(() => account.wallet.listPendingBattles(), { code: 'FORGE_STORAGE_CORRUPT' });
});

it('parses Luban JsonAsset payloads, enforces requireLubanRow, and supports grouped Tables', () => {
    const mockJsonAsset = {
        json: [
            {
                id: 1001,
                title: '每日补给',
                subtitle: '每日领取',
                badge: '免费',
                shelf: 1,
                cardStyle: 1,
                sort: 10,
                iconKey: 'gift',
                payment: { $type: 'PayFree' },
                reward: { currency: 2, amount: 20 },
                rules: [],
            },
        ],
    };
    const tb = parseLubanTable(TbShopItems, mockJsonAsset);
    assert.equal(requireLubanRow(tb, 1001).reward.amount, 20);
    assert.throws(
        () => requireLubanRow(tb, 9999),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_CONFIG_NOT_FOUND',
    );

    const tables = new Tables((file) =>
        file === 'shop-items'
            ? mockJsonAsset.json
            : [
                  {
                      id: 101,
                      stageId: 1,
                      name: '青梅',
                      subtitle: '清甜多汁',
                      growMs: 1200,
                      goldPerFruit: 10,
                      yieldCount: 3,
                      spriteKey: 'plum',
                  },
              ],
    );
    assert.equal(tables.TbShopItems.getDataList().length, 1);
    assert.equal(tables.TbCrops.get(101)?.name, '青梅');
});

const [daily, featured] = JSON.parse(readFileSync('assets/res/lobby/config/shop-items.json', 'utf8'));

it('combines daily free claims with unlock rules, first bonuses and dependent goods', () => {
    const { disk } = memory();
    let today = '01';
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'), () => today);
    const first = new ShopItem(featured);
    const gift = new ShopItem({
        ...daily,
        rules: [
            ...daily.rules,
            { $type: 'RuleFirstBonus', multiplier: 3 },
            { $type: 'RuleUnlockAfter', prevGoodsId: first.id },
        ],
    });
    const next = new ShopItem({
        ...daily,
        id: 9001,
        rules: [{ $type: 'RuleUnlockAfter', prevGoodsId: gift.id }],
    });
    assert.equal(account.inspectGoods(gift).status, 'locked');
    assert.equal(account.purchase(gift).status, 'locked');
    assert.equal(account.inspectGoods(next).status, 'locked');
    assert.equal(account.purchase(first).status, 'purchased');
    assert.equal(account.inspectGoods(gift).effectiveReward.amount, 60);
    assert.deepEqual(account.purchase(gift), {
        status: 'purchased',
        reward: { currency: CurrencyId.DIAMOND, amount: 60 },
    });
    assert.equal(account.purchase(gift).status, 'limit-reached');
    assert.equal(account.inspectGoods(next).status, 'available');
    today = '02';
    assert.equal(account.inspectGoods(gift).effectiveReward.amount, 20);
    assert.equal(account.purchase(gift).status, 'purchased');
    assert.equal(account.diamonds(), 180);
    today = '01';
    assert.equal(account.purchase(gift).status, 'limit-reached');
});

it('allocates the automatic order ID and grants in one WAL write, with at most one read per slot', () => {
    const { disk, journals, reads } = memory();
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    const goods = new ShopItem(featured);
    account.inspectGoods(goods);
    reads.clear();
    assert.equal(account.purchase(goods).status, 'purchased');
    assert.equal(journals.length, 1);
    for (const [slot, count] of reads) assert.equal(count, 1, slot);
    assert.equal(account.purchase(goods).status, 'insufficient-currency');
    assert.equal(journals.length, 1);
    assert.equal(account.reserveActionId(), 2);
});

it('does not restore a multi-purchase lifetime quota from a single historical receipt', () => {
    const { disk, files } = memory();
    const goods = new ShopItem({
        ...daily,
        rules: [{ $type: 'RuleLimit', cycle: LimitCycle.LIFETIME, maxCount: 2 }],
    });
    const account = new AccountStore(TransactionalPersistStore.open(disk, 'shop:'));
    assert.equal(account.purchase(goods, 1).status, 'purchased');
    assert.equal(account.purchase(goods, 2).status, 'purchased');
    const key = 'shop.count.life/' + goods.id;
    files.set('shop:' + key, 'bad');
    files.set('shop:@backup/' + encodeURIComponent(key), 'bad');
    const resumed = new AccountStore(TransactionalPersistStore.open({ ...disk }, 'shop:'));
    assert.equal(resumed.purchase(goods, 1).status, 'already-purchased');
    assert.equal(resumed.purchase(goods, 3).status, 'pending-recovery');
    assert.equal(resumed.diamonds(), 40);
});

it('validates inherited prefab roles and resolves reference overrides in each instance', async () => {
    const path = 'assets/res/lobby/prefabs/LobbyShopPopup.prefab';
    const base = JSON.parse(await readFile(path, 'utf8')),
        id = JSON.parse(await readFile(path + '.meta', 'utf8')).uuid;
    const viewScript = 'assets/code/lobby/shop/LobbyShopPopup.ts';
    const components = await readViewComponents(process.cwd(), [viewScript], createSourceWorkspace());
    const script = base.find((r: Record<string, unknown>) => 'forgePanel' in r);
    const viewId = base[script.__prefab.__id__].fileId;
    const root = base[base[0].data.__id__],
        rootId = base[root._prefab.__id__].fileId;
    const panel = base[script.forgePanel.__id__],
        panelId = base[panel._prefab.__id__].fileId;
    const asset = { __uuid__: id };
    const instance = (fileId: string, broken = false) => ({
        _prefab: {
            asset,
            instance: {
                fileId,
                propertyOverrides: broken
                    ? [{ targetInfo: { localID: [viewId] }, propertyPath: ['forgePanel'], value: null }]
                    : [],
            },
        },
    });
    const baseTree = await prefabTree(base, () => undefined);
    const validate = async (records: unknown[]) => {
        const tree = await prefabTree(records, (uuid: string) => (uuid === id ? base : undefined));
        const diagnostics: { code: string; message: string }[] = [];
        discoverViews(
            [
                { path, tree: baseTree },
                { path: 'test.prefab', tree },
            ],
            components,
            { components: 0, paths: 0, authoredViewRoles: 0 },
            (code: string, message: string) => diagnostics.push({ code, message }),
        );
        return diagnostics;
    };
    const header = { data: { __id__: 1 } };
    assert.deepEqual(await validate([header, instance('variant')]), []);
    assert.ok((await validate([header, instance('changed', true)])).some((d) => d.message.includes('forgePanel')));
    const makePair = (dest: number, targetId: string) => [
        header,
        {
            _children: [{ __id__: 2 }, { __id__: 3 }],
            _prefab: {
                targetOverrides: [
                    {
                        source: { __id__: 2 },
                        sourceInfo: { localID: [viewId] },
                        propertyPath: ['forgePanel'],
                        target: { __id__: dest },
                        targetInfo: { localID: [targetId] },
                    },
                ],
            },
        },
        instance('left'),
        instance('right'),
    ];
    assert.deepEqual(await validate(makePair(2, panelId)), []);
    assert.ok((await validate(makePair(2, 'missing-node'))).some((d) => d.message.includes('forgePanel')));
    assert.ok((await validate(makePair(3, panelId))).some((d) => d.message.includes('forgePanel')));
    assert.ok((await validate(makePair(2, rootId))).some((d) => d.message.includes('mask host')));
});
