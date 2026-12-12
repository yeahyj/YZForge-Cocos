import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineViewKey, type PersistKey } from '@forge/contracts';
import { PersistStore, Scope, SystemClockDriver, TransactionalPersistStore } from '@forge/core';
import { AssetCache, UIManager, createPlayerSessions } from '@forge/runtime';
import { FaultStorage } from './helpers/fault-storage.ts';
import { createMemoryNodeHost } from './helpers/memory-node-host.ts';

const level: PersistKey<number> = {
    id: 'level',
    version: 1,
    defaultValue: () => 0,
    validate: (v): v is number => Number.isSafeInteger(v),
};
const wallet = { ledgerId: 'wallet', initialState: () => 0, validateState: level.validate };
const order = {
    orderId: 'grant-1',
    channel: 'local',
    productId: 'bonus',
    payload: 2,
    applyState: (balance: number) => balance + 2,
};

function setup(disk = new FaultStorage(), persist?: PersistStore) {
    const scope = new Scope('app');
    const host = createMemoryNodeHost();
    const assets = scope.own(
        new AssetCache({
            load: async () => {
                throw Error('unexpected');
            },
            release() {},
        }),
    );
    const ui = scope.own(
        new UIManager({ host, rootNode: host.createNode('root'), assets, clock: new SystemClockDriver() }),
    );
    if (persist) scope.own(persist);
    const storage = scope.own(TransactionalPersistStore.open(disk, 'app:', persist));
    return { disk, storage, scope, ui, host, ...createPlayerSessions(scope, storage, ui) };
}

it('isolates app, player, slot and round lifetimes while rejecting stale work after A → B → A', async () => {
    const app = setup();
    const seen: Array<string | undefined> = [];
    app.player.subscribe(() => {
        seen.push(app.player()?.playerId);
    });
    app.storage.set(level, 99);
    const a = app.switchPlayer('A');
    assert.equal(a, app.switchPlayer('A'));
    const first = a.startGame();
    first.onDispose(() => {
        assert.throws(() => a.startGame(), { code: 'FORGE_PLAYER_BUSY' });
    });
    const second = a.startGame();
    assert.ok(first.disposed);
    assert.ok(!a.scope.disposed);
    a.storage.set(level, 12);
    const oldWallet = a.storage.openLedger(wallet);
    oldWallet.prepareOrder(order);
    const b = app.switchPlayer('B');
    assert.ok(second.disposed);
    assert.equal(b.storage.get(level), 0);
    assert.deepEqual(b.storage.openLedger(wallet).listPending(), []);
    b.storage.set(level, 34);
    const again = app.switchPlayer('A');
    assert.notEqual(again.scope, a.scope);
    assert.notEqual(again.storage, a.storage);
    assert.equal(
        a.scope.commit(() => again.storage.set(level, -1)),
        false,
    );
    assert.throws(() => a.storage.set(level, 42), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.throws(() => oldWallet.commitOrder(order), { code: 'FORGE_STORAGE_DISPOSED' });
    assert.throws(() => a.startGame(), { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(again.storage.get(level), 12);
    assert.equal(app.storage.get(level), 99);
    const ledger = again.storage.openLedger(wallet);
    assert.deepEqual(
        ledger.listPending().map((item) => item.orderId),
        [order.orderId],
    );
    assert.equal(again.storage.commitReceipt(ledger, order).state, 2);
    const restarted = app.restartSession();
    assert.ok(again.scope.disposed);
    assert.equal(restarted.storage.openLedger(wallet).commitOrder(order).status, 'duplicate');
    assert.equal(restarted.storage.get(level), 12);
    app.logout();
    app.logout();
    assert.equal(app.player(), null);
    assert.throws(() => app.restartSession(), { code: 'FORGE_PLAYER_MISSING' });
    assert.deepEqual(seen, ['A', 'B', 'A', 'A', undefined]);
    app.scope.dispose();
    assert.throws(() => app.switchPlayer('B'), { code: 'FORGE_SCOPE_DISPOSED' });
    await app.scope.whenSettled();
});

it('recovers only the selected slot after process restart without delimiter collisions', () => {
    const app = setup();
    app.switchPlayer('a/b', 'c').storage.set(level, 6);
    app.switchPlayer('a/b', 'd').storage.openLedger(wallet).prepareOrder(order);
    const other = app.switchPlayer('a', 'b/c');
    assert.equal(other.storage.get(level), 0);
    other.storage.set(level, 8);
    app.scope.dispose();
    assert.equal(app.player(), null);
    const restored = setup(app.disk.restart());
    assert.equal(restored.switchPlayer('a/b', 'c').storage.get(level), 6);
    assert.deepEqual(restored.player()!.storage.openLedger(wallet).listPending(), []);
    assert.equal(restored.switchPlayer('a', 'b/c').storage.get(level), 8);
    const ledger = restored.switchPlayer('a/b', 'd').storage.openLedger(wallet);
    assert.equal(ledger.listPending().length, 1);
    assert.equal(ledger.commitOrder(order).state, 2);
    restored.scope.dispose();
});

it('keeps the old writer usable if validation, transaction isolation or save flush blocks switching', () => {
    const app = setup();
    const a = app.switchPlayer('A');
    for (const id of ['', '   ', 'a'.repeat(128)]) {
        assert.throws(() => app.switchPlayer(id), { code: 'FORGE_PLAYER_INVALID' });
    }
    a.storage.transaction(() => {
        assert.throws(() => app.logout(), { code: 'FORGE_PLAYER_BUSY' });
        assert.throws(() => app.switchPlayer('B'), { code: 'FORGE_PLAYER_BUSY' });
    });
    a.storage.set(level, 10);
    app.disk.arm(({ op }) => (op === 'set' ? 'fail' : undefined));
    assert.throws(() => app.switchPlayer('B'));
    assert.equal(app.player(), a);
    assert.equal(a.scope.disposed, false);
    app.disk.arm();
    a.storage.set(level, 11);
    a.scope.onDispose(() => {
        assert.throws(() => app.switchPlayer('C'), { code: 'FORGE_PLAYER_BUSY' });
    });
    app.switchPlayer('B');
    assert.equal(app.switchPlayer('A').storage.get(level), 11);
    app.scope.dispose();
});

it('retries failed teardown writes and revokes the old handle before reopening the same slot', () => {
    const disk = new FaultStorage();
    const persist = new PersistStore('app:', disk);
    const app = setup(disk, persist);
    const first = app.switchPlayer('A');
    const nested = first.storage.in('world').in('island');
    const preferences = persist.in('player:["A","default"]').in('world').in('island');
    const ledger = nested.openLedger(wallet);
    first.scope.onDispose(() => {
        first.storage.set(level, 25);
        nested.set(level, 13);
    });
    app.disk.arm(({ op }) => (op === 'set' ? 'fail' : undefined));
    assert.throws(() => app.switchPlayer('B'), { code: 'FORGE_SCOPE_DISPOSE_FAILED' });
    assert.equal(app.player(), null);
    assert.throws(() => app.switchPlayer('A'));
    app.disk.arm();
    const revoked = { code: 'FORGE_STORAGE_DISPOSED' };
    assert.throws(() => preferences.set(level, 40), revoked);
    assert.throws(() => first.storage.get(level), revoked);
    assert.throws(() => first.storage.set(level, -1), revoked);
    assert.throws(() => first.storage.in('late'), revoked);
    assert.throws(() => nested.remove(level), revoked);
    assert.throws(() => nested.transaction(() => nested.set(level, -2)), revoked);
    assert.throws(() => ledger.commitOrder(order), revoked);
    const next = app.switchPlayer('A');
    assert.notEqual(first.storage, next.storage);
    assert.equal(next.storage.get(level), 25);
    const resumed = next.storage.in('world').in('island');
    assert.equal(resumed.get(level), 13);
    assert.equal(resumed.openLedger(wallet).getState(), 0);
    assert.throws(() => first.storage.set(level, 8), { code: 'FORGE_STORAGE_DISPOSED' });
    app.scope.dispose();
});

it('reopens unconfirmed player and child journals without applying the same grant twice', () => {
    for (const exit of ['restart', 'logout', 'switch', 'nested'] as const) {
        const app = setup();
        const old = app.switchPlayer('A');
        const slot = exit === 'nested' ? old.storage.in('island') : old.storage;
        const ledger = slot.openLedger(wallet);
        const wal = slot.prefix + '@wal';
        app.disk.arm(({ op, key }, phase) => {
            if (key !== wal) return;
            if (op === 'set' && phase === 'after') return 'fail';
            if (op === 'get' && app.disk.files.has(wal)) return 'fail';
        });
        assert.throws(() => slot.commitReceipt(ledger, order, () => slot.set(level, 25)), {
            code: 'FORGE_STORAGE_COMMIT_UNKNOWN',
        });
        app.disk.arm();
        const committed = app.disk.files.get(wal);
        assert.ok(committed);
        assert.throws(() => slot.set(level, 0), { code: 'FORGE_STORAGE_COMMIT_UNKNOWN' });
        if (exit === 'restart') app.restartSession();
        if (exit === 'logout' || exit === 'nested') app.logout();
        if (exit === 'switch') assert.equal(app.switchPlayer('B').storage.get(level), 0);
        assert.ok(old.scope.disposed);
        assert.throws(() => ledger.commitOrder(order), { code: 'FORGE_STORAGE_DISPOSED' });
        if (exit !== 'restart') assert.equal(app.disk.files.get(wal), committed);
        const next = app.switchPlayer('A');
        const recovered = exit === 'nested' ? next.storage.in('island') : next.storage;
        assert.equal(recovered.get(level), 25);
        assert.equal(recovered.openLedger(wallet).commitOrder(order).status, 'duplicate');
        assert.equal(recovered.openLedger(wallet).getState(), 2);
        assert.equal(app.disk.files.has(wal), false);
        app.scope.dispose();
    }
});

it('reports subscriber errors separately after a player change or logout has committed', (t) => {
    const app = setup();
    const first = app.switchPlayer('A');
    const errors = t.mock.method(console, 'error', () => {});
    const seen: (string | undefined)[] = [];
    app.player.subscribe(() => {
        throw Error('broken observer');
    });
    app.player.subscribe(() => {
        seen.push(app.player()?.playerId);
    });
    const next = app.switchPlayer('B');
    assert.equal(app.player(), next);
    assert.ok(first.scope.disposed);
    app.logout();
    assert.equal(app.player(), null);
    assert.deepEqual(seen, ['B', undefined]);
    assert.equal(errors.mock.callCount(), 2);
    app.scope.dispose();
});

it('cancels player windows and isolates a new loader from the previous pending installation', async () => {
    const app = setup();
    const key = defineViewKey<void, string, 'popup'>('account.status', 'popup');
    const oldPlayer = app.switchPlayer('A');
    let begin!: () => void, finish!: () => void;
    const started = new Promise<void>((resolve) => {
        begin = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let staleInstalls = 0;
    oldPlayer.registerFeature(
        'account.',
        async () => {
            begin();
            await gate;
            return {
                install() {
                    staleInstalls++;
                },
            };
        },
        (scope) => scope,
    );
    const pending = oldPlayer.open(key);
    await started;
    const b = app.switchPlayer('B');
    assert.equal((await pending).status, 'cancelled');
    assert.equal((await oldPlayer.open(key)).status, 'cancelled');
    let mounts = 0;
    b.registerFeature<Scope>(
        'account.',
        async () => ({
            install(scope) {
                scope.own(
                    app.ui.register({
                        key,
                        createView: () => ({
                            node: app.host.createNode('status'),
                            onMount(session) {
                                if (++mounts === 1) void session.finish(b.playerId);
                            },
                        }),
                    }),
                );
            },
        }),
        (scope) => scope,
    );
    assert.deepEqual(await b.open(key), { status: 'completed', value: 'B' });
    finish();
    await oldPlayer.scope.whenSettled();
    assert.equal(staleInstalls, 0);
    const active = b.open(key);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(mounts, 2);
    app.switchPlayer('A');
    assert.equal((await active).status, 'cancelled');
    assert.equal((await app.ui.open(key)).status, 'failed');
    assert.equal(app.ui.inspectScopes().children.length, 0);
    app.scope.dispose();
});

it('revokes registrations returned by a stale asynchronous installer during the next player installation', async () => {
    const app = setup();
    const oldKey = defineViewKey<void, string, 'popup'>('account.old', 'popup');
    const nextKey = defineViewKey<void, string, 'popup'>('account.next', 'popup');
    function start(playerId: string, key: typeof oldKey) {
        const player = app.switchPlayer(playerId);
        let begin!: () => void, finish!: () => void;
        const started = new Promise<void>((resolve) => {
            begin = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            finish = resolve;
        });
        player.registerFeature<Scope>(
            'account.',
            async () => ({
                async install(scope) {
                    begin();
                    await gate;
                    scope.own(
                        app.ui.register({
                            key,
                            createView: () => ({
                                node: app.host.createNode('account'),
                                onMount(session) {
                                    void session.finish(playerId);
                                },
                            }),
                        }),
                    );
                },
            }),
            (scope) => scope,
        );
        return { player, started, finish, result: player.open(key) };
    }
    const first = start('A', oldKey);
    await first.started;
    const next = start('B', nextKey);
    await next.started;
    first.finish();
    await first.player.scope.whenSettled();
    next.finish();
    assert.equal((await first.result).status, 'cancelled');
    assert.deepEqual(await next.result, { status: 'completed', value: 'B' });
    assert.equal((await next.player.open(oldKey)).status, 'failed');
    assert.deepEqual(await next.player.open(nextKey), { status: 'completed', value: 'B' });
    app.scope.dispose();
});
