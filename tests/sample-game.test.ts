import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { computed, effect, parseLubanTable, RedDotEngine, Scope, signal, TransactionalPersistStore } from '@forge/core';
import { CurrencyId, LimitCycle, ShopItem, TbCrops, TbShopItems } from '@code/shared/contracts/cfg/schema';
import { LobbyRedDots } from '@code/shared/contracts/lobby-contract';
import { BattleStageViewModel } from '../assets/code/battle/stage/BattleStageViewModel';
import { AccountStore, dailyFreeOrderId } from '../assets/code/lobby/account/AccountStore';
import { LobbyShopViewModel } from '../assets/code/lobby/shop/LobbyShopViewModel';
import { LobbyHomeViewModel, StageCatalog } from '../assets/code/lobby/home/LobbyHomeViewModel';
import { compileLuban, projectLubanRows } from '../tools/forge/luban.mjs';
import { createMemoryNodeHost } from './helpers/memory-node-host';
import { memory } from './helpers/ledger-memory.ts';
import { encodeEnvelope } from '../assets/forge/core/storage-envelope.ts';

const { luban } = JSON.parse(readFileSync('forge.config.json', 'utf8'));
const projection = luban.projections.stages;
const [crop] = JSON.parse(readFileSync('assets/res/battle/config/crops.json', 'utf8'));
const [freeItem, paidItem] = JSON.parse(readFileSync('assets/res/lobby/config/shop-items.json', 'utf8'));

function createAccount() {
    const day = signal('2026-12-01');
    const disk = new Map<string, string>();
    const journal = TransactionalPersistStore.open(
        {
            getItem: (key) => disk.get(key) ?? null,
            setItem: (key, value) => void disk.set(key, value),
            removeItem: (key) => void disk.delete(key),
        },
        'sample:',
    );
    return { account: new AccountStore(journal, day), day, journal };
}

const catalog = parseLubanTable(
    TbShopItems,
    JSON.parse(readFileSync('assets/res/lobby/config/shop-items.json', 'utf8')),
);
const quotaKey = 'shop.count.daily/1003';
const primary = 'sample:' + quotaKey;
const backup = 'sample:@backup/' + encodeURIComponent(quotaKey);

it('reads each quota slot only once when purchasing before the shop opens', () => {
    const { disk, reads } = memory();
    const journal = TransactionalPersistStore.open(disk, 'sample:');
    const account = new AccountStore(journal, () => '2026-12-15');
    assert.equal(account.purchase(catalog.get(1001)!).status, 'purchased');
    for (const key of ['shop.count.daily/1001', 'shop.count.life/1001']) {
        assert.equal(reads.get('sample:' + key), 1);
        assert.equal(reads.get('sample:@backup/' + encodeURIComponent(key)), 1);
    }
    journal.dispose();
});

it('preserves paid daily limits through date correction and a cold restart', () => {
    const { account, journal, day } = createAccount();
    for (const id of [1001, 1002, 1003, 1003, 1003, 1002])
        assert.equal(account.purchase(catalog.get(id)!).status, 'purchased');
    const box = catalog.get(1003)!;
    assert.equal(account.purchase(box).status, 'limit-reached');
    day.set('2026-12-02');
    for (const id of [1003, 1002]) assert.equal(account.purchase(catalog.get(id)!).status, 'purchased');
    day.set('2026-12-01');
    assert.equal(account.inspectGoods(box).limit?.used, 3);
    assert.equal(account.purchase(box).status, 'limit-reached');
    const disk = journal.disk;
    journal.dispose();
    const cold = new AccountStore(TransactionalPersistStore.open(disk, 'sample:'), day);
    assert.equal(cold.purchase(box).status, 'limit-reached');
    assert.deepEqual([cold.gold(), cold.diamonds()], [0, 60]);
    day.set('2026-12-02');
    assert.equal(cold.inspectGoods(box).limit?.used, 1);
    cold.wallet.journal.dispose();
});

it('chooses the latest valid quota in either slot and blocks conflicting revisions', () => {
    for (const stale of [primary, backup, 'conflict']) {
        const { files, disk } = memory();
        const open = () => new AccountStore(TransactionalPersistStore.open(disk, 'sample:'), () => '2026-12-15');
        const account = open(),
            box = catalog.get(1003)!;
        for (const id of [1001, 1002, 1003]) account.purchase(catalog.get(id)!);
        const early = files.get(primary)!;
        for (const id of [1003, 1003, 1002]) account.purchase(catalog.get(id)!);
        account.wallet.journal.dispose();
        if (stale === 'conflict') {
            const seq = JSON.parse(files.get(primary)!).seq;
            files.set(
                backup,
                encodeEnvelope(
                    { id: quotaKey, version: 2, defaultValue: () => null, validate: (v): v is unknown => v != null },
                    JSON.parse(JSON.parse(early).payload),
                    seq,
                ),
            );
        } else files.set(stale, early);
        const cold = open();
        assert.equal(cold.inspectGoods(box).status, stale === 'conflict' ? 'pending-recovery' : 'sold-out');
        assert.equal(cold.purchase(box).status, stale === 'conflict' ? 'pending-recovery' : 'limit-reached');
        assert.deepEqual([cold.gold(), cold.diamonds()], [20, 50]);
        cold.wallet.journal.dispose();
    }
});

it('migrates the previous daily record and refuses to reopen retired days', () => {
    const { disk, files } = memory();
    const legacy = { day: '2026-10-01', count: 3 };
    files.set(
        primary,
        encodeEnvelope(
            { id: quotaKey, version: 1, defaultValue: () => legacy, validate: (v): v is typeof legacy => v != null },
            legacy,
            1,
        ),
    );
    const day = signal(legacy.day);
    const journal = TransactionalPersistStore.open(disk, 'sample:');
    const account = new AccountStore(journal, day);
    const box = catalog.get(1003)!;
    assert.equal(account.purchase(box).status, 'limit-reached');
    account.wallet.settleBattle({ runId: 1, harvestedFruit: 64, earnedGold: 640 });
    account.purchase(catalog.get(1002)!);
    for (let i = 1; i <= 32; i++) {
        day.set(new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10));
        assert.equal(account.purchase(box).status, 'purchased');
        assert.equal(account.purchase(catalog.get(1002)!).status, 'purchased');
    }
    day.set(legacy.day);
    assert.equal(account.purchase(box).status, 'pending-recovery');
    assert.equal(JSON.parse(JSON.parse(files.get(primary)!).payload).days.length, 31);
    journal.dispose();
});

it('shows first harvest time including travel when the crop grows before the picker arrives', () => {
    for (const growMs of [500, 1000, 2150]) {
        const rows = [{ ...crop, growMs }];
        const { account } = createAccount();
        const home = new LobbyHomeViewModel(account, new StageCatalog(rows));
        const stage = new BattleStageViewModel(parseLubanTable(TbCrops, rows), home.startBattle(), account.wallet);
        const readyMs = Math.max(1000, growMs);
        assert.ok(home.stageHint().includes(`${readyMs / 1000}s 可采摘`));
        stage.advanceTo(readyMs - 1);
        assert.equal(stage.harvest(), false);
        stage.advanceTo(readyMs);
        assert.equal(stage.harvest(), true);
    }
});

it('projects a fourth row into the next lobby page and settles it from the detailed battle row', () => {
    const rows = [3, 7, 2, 47].map((stageId, index) => ({ ...crop, stageId, id: 200 + index }));
    Object.assign(rows[3], { name: '杏子', growMs: 2150, goldPerFruit: 14, yieldCount: 5 });
    const entries = projectLubanRows(rows, projection);
    assert.deepEqual(entries[3], { stageId: 47, name: '杏子', growMs: 2150 });
    const { account } = createAccount();
    const home = new LobbyHomeViewModel(account, parseLubanTable(StageCatalog, entries));
    assert.equal(home.selectedStageId(), 3);
    assert.match(home.tabs()[2]!.caption, /下页.*1\/2/);
    home.activateTab(2);
    assert.equal(home.selectedStageId(), 2);
    home.activateTab(1);
    assert.equal(home.selectedStageId(), 47);
    assert.match(home.stageHint(), /2\.15s.*杏子/);
    const stage = new BattleStageViewModel(parseLubanTable(TbCrops, rows), home.startBattle(), account.wallet);
    assert.equal(stage.crop.name, '杏子');
    stage.advanceTo(2149);
    assert.equal(stage.harvest(), false);
    stage.advanceTo(2150);
    assert.equal(stage.harvest(), true);
    assert.equal(stage.settle().earnedGold, 70);
    assert.equal(account.gold(), 120);
    home.activateTab(2);
    assert.equal(home.selectedStageId(), 3);
});

it('keeps each of one to nine stages reachable with three slots and no invalid run reservations', () => {
    for (let count = 1; count <= 9; count++) {
        const rows = Array.from({ length: count }, (_, index) => ({ ...crop, stageId: index + 10 }));
        const { account } = createAccount();
        const home = new LobbyHomeViewModel(account, new StageCatalog(projectLubanRows(rows, projection)));
        const seen = new Set<number>();
        for (let page = 0; page < count; page++) {
            const tabs = home.tabs();
            for (let slot = 0; slot < 3; slot++) {
                const tab = tabs[slot];
                const before = home.selectedStageId();
                home.activateTab(slot);
                if (!tab) assert.equal(home.selectedStageId(), before);
                else if (tab.kind === 'stage') seen.add(home.selectedStageId());
            }
            if (count <= 3 || home.selectedStageId() === rows[0].stageId) break;
        }
        assert.deepEqual(
            [...seen],
            rows.map((row) => row.stageId),
        );
        assert.throws(() => home.startBattle(-1), { code: 'FORGE_CONFIG_NOT_FOUND' });
        assert.equal(home.startBattle().runId, 1);
    }
});

it('rejects duplicated or incomplete stage indexes before use', () => {
    assert.throws(() => projectLubanRows([crop, crop], projection), /Duplicate stageId/);
    assert.throws(() => projectLubanRows([{ stageId: 1 }], projection), /Missing name/);
    assert.throws(() => projectLubanRows([crop], { fields: ['stageId'], key: 'id' }), /Missing key/);
    assert.throws(() => parseLubanTable(StageCatalog, []), { code: 'FORGE_CONFIG_NOT_FOUND' });
    assert.throws(() => parseLubanTable(StageCatalog, [crop, crop]), { code: 'FORGE_LUBAN_JSON_INVALID' });
    assert.throws(() => parseLubanTable(StageCatalog, [{ ...crop, growMs: 0 }]), { code: 'FORGE_LUBAN_JSON_INVALID' });
});

it('reports a changed projection as stale without overwriting generated assets', async () => {
    const before = readFileSync('assets/res/lobby/config/stages.json', 'utf8');
    const stages = { ...projection, fields: [...projection.fields, 'goldPerFruit'] };
    const result = await compileLuban(
        process.cwd(),
        {
            ...luban,
            outputManifest: undefined,
            projections: { ...luban.projections, stages },
        },
        { write: false },
    );
    assert.ok(result.diagnostics.some((d) => d.code === 'FORGE_LUBAN_STALE' && d.file?.endsWith('stages.json')));
    assert.equal(readFileSync('assets/res/lobby/config/stages.json', 'utf8'), before);
});

it('runs projection checks while validating a staged table edit and reports the output and missing field', async () => {
    const stages = { ...projection, fields: [...projection.fields, 'badField'] };
    const result = await compileLuban(
        process.cwd(),
        { ...luban, projections: { stages } },
        { write: false, stagedConf: luban.conf },
    );
    assert.equal(result.diagnostics[0]?.code, 'FORGE_LUBAN_PROJECTION');
    assert.match(result.diagnostics[0].message, /stages from crops.json.*badField/);
});

it('uses the same unlock, shortfall, bonus and quota order in display and fresh transactions', () => {
    const { account, day } = createAccount();
    const unlock = new ShopItem(freeItem);
    const item = new ShopItem({
        ...paidItem,
        payment: { $type: 'PayCurrency', currency: CurrencyId.GOLD, amount: 60 },
        reward: { currency: CurrencyId.GOLD, amount: 80 },
        rules: [
            { $type: 'RuleUnlockAfter', prevGoodsId: unlock.id },
            { $type: 'RuleFirstBonus', multiplier: 2 },
            { $type: 'RuleLimit', cycle: LimitCycle.DAILY, maxCount: 1 },
        ],
    });
    assert.equal(account.inspectGoods(item).lockedByGoodsId, unlock.id);
    assert.deepEqual(account.purchase(item), { status: 'locked', requiredGoodsId: unlock.id });
    assert.equal(account.purchase(unlock).status, 'purchased');
    const short = account.inspectGoods(item);
    assert.equal(short.status, 'insufficient-currency');
    assert.deepEqual(short.missingCurrency, { currency: CurrencyId.GOLD, shortfall: 10 });
    assert.deepEqual(account.purchase(item), { status: short.status, ...short.missingCurrency });
    account.wallet.settleBattle({ runId: 99, earnedGold: 10, harvestedFruit: 1 });
    const states: string[] = [];
    const observer = effect(() => void states.push(account.inspectGoods(item).status));
    const before = account.inspectGoods(item);
    assert.equal(before.bonusMultiplier, 2);
    assert.deepEqual(account.purchase(item, 20), { status: 'purchased', reward: before.effectiveReward });
    assert.deepEqual(account.purchase(item, 20), { status: 'already-purchased', reward: before.effectiveReward });
    assert.deepEqual(account.purchase(item, 21), { status: 'limit-reached', cycle: LimitCycle.DAILY });
    assert.equal(account.gold(), 160);
    day.set('2026-12-02');
    assert.equal(account.inspectGoods(item).bonusMultiplier, 1);
    assert.equal(account.purchase(item, 21).status, 'purchased');
    assert.equal(account.gold(), 180);
    assert.deepEqual(states, ['available', 'sold-out', 'available', 'sold-out']);
    observer.dispose();
});

it('re-reads limits inside the transaction even if the displayed cached offer is stale', () => {
    const { account, journal } = createAccount();
    const item = new ShopItem({
        ...paidItem,
        rules: [{ $type: 'RuleLimit', cycle: LimitCycle.LIFETIME, maxCount: 1 }],
    });
    assert.equal(account.inspectGoods(item).status, 'available');
    journal.set(
        {
            id: 'shop.count.life/' + item.id,
            version: 1,
            defaultValue: () => 0,
            validate: (v): v is number => Number.isSafeInteger(v),
        },
        1,
    );
    assert.deepEqual(account.purchase(item), { status: 'limit-reached', cycle: LimitCycle.LIFETIME });
    assert.equal(account.inspectGoods(item).status, 'sold-out');
    assert.equal(account.gold(), 50);
    assert.equal(account.diamonds(), 0);
    assert.equal(account.reserveActionId(), 1);
});

it('preserves the pending quote without charging twice when another order consumes the first bonus', () => {
    const { account } = createAccount();
    const goods = new ShopItem(paidItem);
    account.wallet.settleBattle({ runId: 9, earnedGold: 100, harvestedFruit: 10 });
    const seq = account.reserveActionId();
    const orderId = 'shop.order:' + seq;
    const original = account.wallet.receipts.prepareOrder({
        orderId,
        channel: 'shop.order',
        productId: String(goods.id),
        payload: {
            payment: { currency: CurrencyId.GOLD, amount: 30 },
            reward: { currency: CurrencyId.DIAMOND, amount: 100 },
            firstBonusApplied: true,
        },
    });
    assert.equal(account.purchase(goods).status, 'purchased');
    assert.equal(account.purchase(goods, seq).status, 'pending-recovery');
    assert.deepEqual(account.wallet.receipts.getReceipt(orderId), original);
    assert.deepEqual([account.gold(), account.diamonds()], [120, 100]);

    // 核对确认未扣款、未发放时，只取消该挂单，保留原始票据。
    account.wallet.receipts.reconcilePending((row) =>
        row.orderId === orderId ? { action: 'cancel' } : { action: 'keep' },
    );
    assert.equal(account.purchase(goods, seq).status, 'cancelled');
    assert.equal(account.purchase(goods).status, 'purchased');
    assert.deepEqual([account.gold(), account.diamonds()], [90, 150]);
});

it('shares the daily count when a free offer switches between single and multiple claims', () => {
    const single = new ShopItem(freeItem);
    const double = new ShopItem({ ...freeItem, rules: [{ ...freeItem.rules[0], maxCount: 2 }] });
    for (const first of [single, double]) {
        const { account, journal, day } = createAccount();
        assert.equal(account.purchase(first).status, 'purchased');
        journal.dispose();
        const resumed = new AccountStore(TransactionalPersistStore.open(journal.disk, 'sample:'), day);
        assert.equal(resumed.inspectGoods(single).status, 'sold-out');
        assert.equal(resumed.purchase(single).status, 'limit-reached');
        assert.equal(resumed.inspectGoods(double).limit?.used, 1);
        assert.equal(resumed.purchase(double).status, 'purchased');
        assert.equal(resumed.purchase(double).status, 'limit-reached');
        assert.equal(resumed.diamonds(), 40);
        day.set('2026-12-02');
        assert.equal(resumed.inspectGoods(single).status, 'available');
    }
});

const freeBonus = new ShopItem({ ...freeItem, rules: [...freeItem.rules, { $type: 'RuleFirstBonus', multiplier: 2 }] });
const freeQuote = {
    payment: { currency: CurrencyId.GOLD, amount: 0 },
    reward: { currency: CurrencyId.DIAMOND, amount: 40 },
    firstBonusApplied: true,
};

it('updates the free claim, first bonus and dependent item together and rolls all of them back on failure', () => {
    const dependent = new ShopItem({
        ...freeItem,
        id: 9001,
        rules: [{ $type: 'RuleUnlockAfter', prevGoodsId: freeBonus.id }],
    });
    for (const delivery of ['not-granted', 'already-granted'] as const) {
        const { account, journal, day } = createAccount();
        const date = day();
        const orderId = dailyFreeOrderId(freeBonus.id, date);
        journal.disk.setItem('sample:receipt/account.wallet/' + encodeURIComponent(orderId), 'broken');
        const evidence = { ledgerId: 'account.wallet', orderId, delivery };
        const reconcile = () => account.reconcileDailyFree(freeBonus.id, date, freeQuote, evidence);
        assert.throws(
            () =>
                journal.transaction(() => {
                    reconcile();
                    throw Error('abort recovery');
                }),
            /abort recovery/,
        );
        assert.equal(account.inspectGoods(dependent).status, 'locked');
        assert.equal(account.diamonds(), 0);
        assert.equal(account.purchase(freeBonus).status, 'pending-recovery');
        const seen: string[][] = [];
        const observer = effect(
            () => void seen.push([account.inspectGoods(freeBonus).status, account.inspectGoods(dependent).status]),
        );
        assert.equal(reconcile().status, delivery === 'not-granted' ? 'purchased' : 'already-purchased');
        assert.equal(reconcile().status, 'already-purchased');
        assert.deepEqual(seen, [
            ['pending-recovery', 'pending-recovery'],
            ['sold-out', 'available'],
        ]);
        observer.dispose();
        journal.dispose();
        day.set('2026-12-02');
        const resumed = new AccountStore(TransactionalPersistStore.open(journal.disk, 'sample:'), day);
        assert.equal(resumed.inspectGoods(freeBonus).isFirstBonusActive, false);
        assert.equal(resumed.purchase(freeBonus).status, 'purchased');
        assert.equal(resumed.diamonds(), delivery === 'not-granted' ? 60 : 20);
    }
});

it('retains a disputed first claim across restart and recognizes a low-level repair without another click', () => {
    const { account, journal, day } = createAccount();
    const orderId = dailyFreeOrderId(freeBonus.id, day());
    journal.disk.setItem('sample:receipt/account.wallet/' + encodeURIComponent(orderId), 'broken');
    assert.equal(account.purchase(freeBonus).status, 'pending-recovery');
    journal.dispose();
    day.set('2026-12-02');
    const resumed = new AccountStore(TransactionalPersistStore.open(journal.disk, 'sample:'), day);
    assert.equal(resumed.purchase(freeBonus).status, 'pending-recovery');
    resumed.wallet.receipts.reconcileOrder(
        {
            orderId,
            channel: 'shop.free',
            productId: String(freeBonus.id),
            payload: freeQuote,
            applyState: (s) => ({ ...s, diamonds: s.diamonds + 40 }),
        },
        { ledgerId: 'account.wallet', orderId, delivery: 'not-granted' },
    );
    assert.equal(resumed.inspectGoods(freeBonus).bonusMultiplier, 1);
    assert.equal(resumed.purchase(freeBonus).status, 'purchased');
    assert.equal(resumed.diamonds(), 60);
});

it('keeps the first disputed date when the next day also has a damaged daily receipt', () => {
    const { account, journal, day } = createAccount();
    const claim = (date: string) => {
        day.set(date);
        const orderId = dailyFreeOrderId(freeBonus.id, date);
        journal.disk.setItem('sample:receipt/account.wallet/' + encodeURIComponent(orderId), 'broken');
        assert.equal(account.purchase(freeBonus).status, 'pending-recovery');
        return { ledgerId: 'account.wallet', orderId, delivery: 'not-granted' } as const;
    };
    const first = claim('2026-12-01');
    const second = claim('2026-12-02');
    assert.equal(account.reconcileDailyFree(freeBonus.id, day(), freeQuote, second).status, 'pending-recovery');
    assert.equal(account.reconcileDailyFree(freeBonus.id, '2026-12-01', freeQuote, first).status, 'purchased');
    assert.throws(() => account.reconcileDailyFree(freeBonus.id, day(), freeQuote, second), {
        code: 'FORGE_RECEIPT_CONFLICT',
    });
    const regular = { ...freeQuote, firstBonusApplied: false, reward: freeBonus.reward };
    assert.equal(account.reconcileDailyFree(freeBonus.id, day(), regular, second).status, 'purchased');
    assert.equal(account.diamonds(), 60);
});

it('isolates invalid offers and tracks reward capacity while a real red dot is mounted', (t) => {
    const { account, journal } = createAccount();
    const invalid = { ...freeItem, id: 9002, reward: { ...freeItem.reward, amount: 0 } };
    const table = parseLubanTable(TbShopItems, [invalid, freeItem]);
    const vm = new LobbyShopViewModel(account, table);
    const host = createMemoryNodeHost();
    const badge = host.createNode('shop');
    const scope = new Scope('shop');
    t.after(() => scope.dispose());
    const dots = new RedDotEngine(host);
    dots.bindSignal(
        LobbyRedDots.shopFree,
        computed(() => account.hasClaimableFreeGoods(table)),
        scope,
    );
    dots.bindNode(LobbyRedDots.shopFree, badge, scope);
    assert.equal(badge.active, true);
    assert.equal(vm.itemView(invalid.id)().status, 'invalid-offer');
    assert.equal(vm.itemView(invalid.id)().interactable, false);
    assert.equal(vm.buy(invalid.id).ok, false);
    assert.equal(journal.inspect().pendingReceiptCount, 0);
    const fill = (orderId: string, diamonds: number) =>
        account.wallet.receipts.commitOrder({
            orderId,
            channel: 'seed',
            productId: 'balance',
            payload: diamonds,
            applyState: (s) => ({ ...s, diamonds }),
        });
    fill('full', Number.MAX_SAFE_INTEGER - 10);
    assert.equal(vm.itemView(freeItem.id)().status, 'balance-full');
    assert.equal(badge.active, false);
    assert.equal(vm.buy(freeItem.id).ok, false);
    assert.equal(account.diamonds(), Number.MAX_SAFE_INTEGER - 10);
    fill('ready', Number.MAX_SAFE_INTEGER - 20);
    assert.equal(badge.active, true);
    assert.equal(vm.buy(freeItem.id).ok, true);
    assert.equal(account.diamonds(), Number.MAX_SAFE_INTEGER);
    assert.equal(badge.active, false);
});
