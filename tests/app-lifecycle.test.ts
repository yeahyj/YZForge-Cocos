import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineViewKey } from '@forge/contracts';
import { Scope, signal, SystemClockDriver, TransactionalPersistStore } from '@forge/core';
import { AssetCache, UIManager, ViewBindings, createPlayerSessions } from '@forge/runtime';
import { createFeatureLoader, featureViews } from '../assets/forge/runtime/feature-loader';
import { FaultStorage } from './helpers/fault-storage.ts';
import { createMemoryNodeHost } from './helpers/memory-node-host';

it('merges pending installations, cleans up failed registrations and allows retry', async () => {
    const owner = new Scope('app');
    let loads = 0,
        cleanups = 0;
    const load = createFeatureLoader<Scope>(
        owner,
        'lobby',
        async () => ({
            install(scope) {
                scope.onDispose(() => {
                    cleanups++;
                });
                loads++;
                if (loads === 1) throw Error('interrupted');
            },
        }),
        (scope) => scope,
    );
    const first = load();
    assert.equal(first, load());
    await assert.rejects(first, /interrupted/);
    assert.equal(owner.inspect().children.length, 0);
    assert.equal(cleanups, 1);
    await Promise.all([load(), load()]);
    await load();
    assert.equal(loads, 2);
    assert.equal(owner.inspect().children.length, 1);
    owner.dispose();
    assert.equal(cleanups, 2);
    await assert.rejects(load(), /FORGE_SCOPE_DISPOSED/);
});

it('tracks late bundles through owner shutdown and never calls their installer', async () => {
    const owner = new Scope();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let installs = 0;
    const load = createFeatureLoader(
        owner,
        'late',
        async () => {
            await gate;
            return {
                install() {
                    installs++;
                },
            };
        },
        (scope) => scope,
    );
    const first = load();
    await Promise.resolve();
    assert.equal(owner.inFlightCount, 1);
    owner.dispose();
    finish();
    await assert.rejects(first, /FORGE_SCOPE_DISPOSED/);
    await owner.whenSettled();
    assert.equal(owner.inFlightCount, 0);
    assert.equal(installs, 0);
});

function setup() {
    const owner = new Scope();
    const host = createMemoryNodeHost();
    const assets = owner.own(
        new AssetCache({
            load: async () => {
                throw Error('unexpected load');
            },
            release() {},
        }),
    );
    const ui = owner.own(
        new UIManager({ rootNode: host.createNode('root'), host, assets, clock: new SystemClockDriver() }),
    );
    return { owner, host, ui };
}

it('completes a popup even when a later cleanup resets a bound number', async () => {
    const { owner, host, ui } = setup();
    const key = defineViewKey<void, string, 'popup'>('demo.count', 'popup');
    const count = signal(100);
    const label = { string: '' };
    ui.register({
        key,
        createView: () => ({
            node: host.createNode('count'),
            onMount(session) {
                new ViewBindings(session.scope, session.visualScope).bindNumber(label, count);
                session.scope.onDispose(() => count.set(0));
                void session.finish('OK');
            },
        }),
    });
    assert.deepEqual(await ui.open(key), { status: 'completed', value: 'OK' });
    assert.deepEqual([label.string, count(), ui.inspectScopes().children.length], ['100', 0, 0]);
    owner.dispose();
});

it('keeps previously registered popups available while a sibling bundle fails and retries', async () => {
    const { owner, host, ui } = setup();
    const help = defineViewKey<void, void, 'popup'>('demo.help', 'popup');
    const payment = defineViewKey<void, void, 'popup'>('demo.payment', 'popup');
    const opened: string[] = [];
    const register = (key: typeof help) =>
        ui.register({
            key,
            createView: () => ({
                node: host.createNode(key.id),
                onMount(session) {
                    opened.push(key.id);
                    void session.finish();
                },
            }),
        });
    register(help);
    let attempts = 0;
    ui.registerBundleLoader('demo.', async () => {
        register(payment);
        if (++attempts === 1) throw Error('failed after registering payment');
    });
    const pending = ui.open(payment);
    const ready = ui.open(help);
    assert.deepEqual(opened, [help.id]);
    assert.equal((await pending).status, 'failed');
    assert.equal((await ready).status, 'completed');
    assert.equal((await ui.open(payment)).status, 'completed');
    assert.equal(attempts, 2);
    assert.deepEqual(opened, [help.id, payment.id]);
    owner.dispose();
});

it('does not mount a partially installed popup while a concurrent bundle is still loading', async () => {
    const { owner, host, ui } = setup();
    const key = defineViewKey<void, void, 'popup'>('demo.dialog', 'popup');
    let registered!: () => void, reject!: () => void;
    const ready = new Promise<void>((resolve) => {
        registered = resolve;
    });
    const gate = new Promise<void>((_, fail) => {
        reject = () => fail(Error('installation failed'));
    });
    let mounts = 0,
        attempts = 0;
    owner.own(
        ui.registerBundleLoader(
            'demo.',
            createFeatureLoader<Scope>(
                owner,
                'demo',
                async () => ({
                    async install(scope) {
                        scope.own(
                            ui.register({
                                key,
                                createView: () => ({
                                    node: host.createNode('dialog'),
                                    onMount(session) {
                                        mounts++;
                                        void session.finish();
                                    },
                                }),
                            }),
                        );
                        if (++attempts === 1) {
                            registered();
                            await gate;
                        }
                    },
                }),
                (scope) => scope,
            ),
        ),
    );
    const first = ui.open(key);
    await ready;
    const second = ui.open(key);
    await Promise.resolve();
    reject();
    assert.deepEqual(
        (await Promise.all([first, second])).map((result) => result.status),
        ['failed', 'failed'],
    );
    assert.equal(mounts, 0);
    assert.equal(ui.inspectScopes().children.length, 0);
    assert.equal((await ui.open(key)).status, 'completed');
    assert.equal(mounts, 1);
    assert.equal(attempts, 2);
    owner.dispose();
});

it('discards late registrations from a failed loader even if its prefix was removed', async () => {
    const { owner, host, ui } = setup();
    const key = defineViewKey<void, void, 'popup'>('demo.late', 'popup');
    let mounts = 0;
    const loader = ui.registerBundleLoader('demo.', async (views) => {
        loader.dispose();
        await Promise.resolve();
        views.register({
            key,
            createView: () => ({
                node: host.createNode('late'),
                onMount(session) {
                    mounts++;
                    void session.finish();
                },
            }),
        });
        throw Error('interrupted');
    });
    assert.equal((await ui.open(key)).status, 'failed');
    assert.equal((await ui.open(key)).status, 'failed');
    assert.equal(mounts, 0);
    owner.dispose();
});

function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { release, promise };
}

const account = defineViewKey<void, string, 'popup'>('account.status.detail', 'popup');
function loginFixture() {
    const { ui, owner, host } = setup();
    const storage = owner.own(TransactionalPersistStore.open(new FaultStorage(), 'login:'));
    const sessions = createPlayerSessions(owner, storage, ui);
    const popup = (value: string, key = account) => ({
        key,
        createView: () => ({
            node: host.createNode(value),
            onMount(session: { finish(result: string): Promise<void> }) {
                void session.finish(value);
            },
        }),
    });
    return { ui, owner, popup, ...sessions };
}

for (const [before, after] of [
    ['account.status.', 'account.'],
    ['account.', 'account.status.'],
    ['account.', 'account.'],
    ['account.', ''],
]) {
    it('isolates a replacement installation ' + before + ' → ' + (after || 'direct registration'), async () => {
        const { ui, owner, switchPlayer, popup } = loginFixture();
        const a = switchPlayer('A');
        const entered = gate(),
            old = gate();
        a.registerFeature(
            before,
            async () => ({
                async install(scope: Scope) {
                    entered.release();
                    await old.promise;
                    scope.own(featureViews(scope, ui).register(popup('A')));
                },
            }),
            (scope) => scope,
        );
        const pending = a.open(account);
        await entered.promise;
        const b = switchPlayer('B');
        assert.deepEqual(await pending, { status: 'cancelled' });
        let installations = 0;
        if (after) {
            b.registerFeature(
                after,
                async () => ({
                    install(scope: Scope) {
                        installations++;
                        scope.own(ui.register(popup('B')));
                    },
                }),
                (scope) => scope,
            );
        } else b.scope.own(ui.register(popup('B')));
        assert.deepEqual(await b.open(account), { status: 'completed', value: 'B' });
        old.release();
        await a.scope.whenSettled();
        assert.deepEqual(await b.open(account), { status: 'completed', value: 'B' });
        assert.equal(installations, after ? 1 : 0);
        owner.dispose();
    });
}

it('rejects delayed callbacks from the previous loader while the replacement is suspended', async () => {
    const { ui, owner, popup } = loginFixture();
    const first = gate(),
        last = gate(),
        old = gate(),
        replacement = gate();
    let attempts = 0;
    const loader: Parameters<typeof ui.registerBundleLoader>[1] = async (views) => {
        const a = ++attempts === 1;
        (a ? first : last).release();
        await (a ? old : replacement).promise;
        views.register(popup(a ? 'A' : 'B'));
    };
    const obsolete = ui.registerBundleLoader('account.', loader);
    const pending = ui.open(account);
    await first.promise;
    owner.own(ui.registerBundleLoader('account.', loader));
    obsolete.dispose();
    const current = ui.open(account);
    await last.promise;
    old.release();
    const expired = await pending;
    assert.equal(expired.status, 'failed');
    assert.match(String(expired.error), /FORGE_UI_BUNDLE_REVOKED/);
    replacement.release();
    assert.deepEqual(await current, { status: 'completed', value: 'B' });
    assert.equal(attempts, 2);
    owner.dispose();
});

it('does not share a pending feature installation across two registrations of the same callback', async () => {
    const { ui, owner, popup } = loginFixture();
    const started = gate(),
        resume = gate();
    let attempts = 0;
    const install = createFeatureLoader<Scope>(
        owner,
        'demo',
        async () => {
            const id = ++attempts;
            if (id === 1) {
                started.release();
                await resume.promise;
            }
            return {
                install(scope) {
                    scope.own(ui.register(popup('batch-' + id)));
                },
            };
        },
        (scope) => scope,
    );
    owner.own(ui.registerBundleLoader('account.', install));
    const first = ui.open(account);
    await started.promise;
    owner.own(ui.registerBundleLoader('account.', install));
    assert.deepEqual(await ui.open(account), { status: 'completed', value: 'batch-2' });
    resume.release();
    assert.equal((await first).status, 'failed');
    assert.deepEqual(await ui.open(account), { status: 'completed', value: 'batch-2' });
    owner.dispose();
});

it('publishes async feature registrations together and rolls back conflicts with direct registrations', async () => {
    const { owner, ui, popup, switchPlayer } = loginFixture();
    const player = switchPlayer('current');
    const sibling = defineViewKey<void, string, 'popup'>('account.notice', 'popup');
    const entered = gate(),
        finish = gate();
    let attempts = 0,
        cleanups = 0;
    player.registerFeature(
        'account.',
        async () => ({
            async install({ scope, views }) {
                attempts++;
                scope.onDispose(() => {
                    cleanups++;
                });
                await Promise.resolve();
                scope.own(views.register(popup('from feature')));
                scope.own(featureViews(scope, ui).register(popup('sibling', sibling)));
                if (attempts === 1) {
                    entered.release();
                    await finish.promise;
                }
            },
        }),
        (scope, views) => ({ scope, views }),
    );
    const opening = player.open(account);
    await entered.promise;
    const joined = player.open(account);
    const direct = ui.register(popup('direct', sibling));
    assert.deepEqual(await player.open(sibling), { status: 'completed', value: 'direct' });
    finish.release();
    for (const result of await Promise.all([opening, joined])) {
        assert.equal(result.status, 'failed');
        assert.match(String(result.error), /FORGE_UI_DUPLICATE_VIEW/);
    }
    assert.deepEqual([attempts, cleanups], [1, 1]);
    assert.deepEqual(await player.open(sibling), { status: 'completed', value: 'direct' });
    direct.dispose();
    assert.deepEqual(await player.open(account), { status: 'completed', value: 'from feature' });
    assert.deepEqual(await player.open(sibling), { status: 'completed', value: 'sibling' });
    assert.equal(attempts, 2);
    owner.dispose();
    assert.equal(cleanups, 2);
});
