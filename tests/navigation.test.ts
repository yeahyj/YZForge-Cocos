import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineViewKey, type OpenResult } from '@forge/contracts';
import { Scope, SystemClockDriver } from '@forge/core';
import { AssetCache, UIManager, popupStep } from '@forge/runtime';
import { createMemoryNodeHost } from './helpers/memory-node-host.ts';

function setup() {
    const owner = new Scope('app');
    const host = createMemoryNodeHost();
    const assets = owner.own(
        new AssetCache({
            load: async () => {
                throw Error('unexpected');
            },
            release() {},
        }),
    );
    const ui = owner.own(
        new UIManager({ host, rootNode: host.createNode('root'), assets, clock: new SystemClockDriver() }),
    );
    return { owner, ui, host };
}

const list = defineViewKey<{ tab: number }, string, 'page'>('demo.list', 'page');
const details = defineViewKey<{ id: string }, number, 'page'>('demo.details', 'page');
const choice = defineViewKey<string, boolean, 'popup'>('demo.choice', 'popup');
const prize = defineViewKey<void, number, 'popup'>('demo.prize', 'popup');

it('backs out the latest popup request across preparing and visible popups', async () => {
    for (const earlierSlow of [true, false]) {
        const { owner, ui, host } = setup();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        ui.register({
            key: choice,
            prepare: () => gate,
            createView: () => ({ node: host.createNode('loading'), onMount() {} }),
        });
        ui.register({ key: prize, createView: () => ({ node: host.createNode('ready'), onMount() {} }) });
        const slow = () => ui.open(choice, 'question');
        const fast = () => ui.open(prize);
        const first = earlierSlow ? slow() : fast();
        const second = earlierSlow ? fast() : slow();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(
            ui.inspect().popups.map((p) => p.viewId),
            earlierSlow ? [choice.id, prize.id] : [prize.id, choice.id],
        );
        assert.equal(await ui.back(), true);
        assert.deepEqual(
            ui.inspect().popups.map((p) => p.viewId),
            [earlierSlow ? choice.id : prize.id],
        );
        assert.equal((await second).status, 'cancelled');
        assert.equal(await ui.back(), true);
        assert.equal((await first).status, 'cancelled');
        release();
        owner.dispose();
    }
});

it('waits for a single exit on repeated back and explicit close requests', async () => {
    const { ui, owner, host } = setup();
    let exits = 0;
    let finish!: () => void;
    const createView = () => ({
        node: host.createNode('slow'),
        onMount() {},
        playExitTransition: () =>
            new Promise<void>((resolve) => {
                exits++;
                finish = resolve;
            }),
    });
    ui.register({ key: list, createView });
    ui.register({ key: prize, createView });
    const page = await ui.navigate(list, { tab: 1 });
    assert.equal(page.status, 'ready');
    const popup = ui.open(prize);
    const back = ui.back();
    const repeat = ui.back();
    assert.equal(exits, 1);
    finish();
    assert.deepEqual(await Promise.all([back, repeat, popup]), [true, true, { status: 'cancelled' }]);
    assert.equal(await ui.back(), false);
    const close = ui.closeTop('page');
    const again = ui.closeTop('page');
    assert.equal(exits, 2);
    finish();
    assert.deepEqual(await Promise.all([close, again, page.result]), [true, true, { status: 'cancelled' }]);
    owner.dispose();
});

it('returns page readiness separately from completion and restores the same instance and arguments on back', async () => {
    const { owner, ui, host } = setup();
    const events: string[] = [];
    let finish!: () => void;
    ui.register({
        key: list,
        createView: () => {
            let scroll = 0;
            return {
                node: host.createNode('list'),
                onMount(session) {
                    events.push('mounted');
                    scroll = session.params.tab * 20;
                    finish = () => {
                        void session.finish('done');
                    };
                },
                onSuspend() {
                    events.push('suspended');
                },
                onResume() {
                    events.push('resumed:' + scroll);
                },
            };
        },
    });
    ui.register({ key: details, createView: () => ({ node: host.createNode('detail'), onMount() {} }) });
    const first = await ui.navigate(list, { tab: 3 });
    assert.equal(first.status, 'ready');
    const next = await ui.navigate(details, { id: 'book' });
    assert.equal(next.status, 'ready');
    assert.deepEqual(
        ui.history().map((page) => page.viewId),
        [list.id, details.id],
    );
    const tab: number = ui.history(list)[0].params.tab;
    assert.equal(tab, 3);
    assert.equal(await ui.back(), true);
    assert.deepEqual(await next.result, { status: 'cancelled' });
    assert.deepEqual(events, ['mounted', 'suspended', 'resumed:60']);
    assert.deepEqual(ui.history(), [{ viewId: list.id, instanceId: first.instanceId, params: { tab: 3 } }]);
    assert.equal(await ui.back(), false);
    finish();
    const result: OpenResult<string> = await first.result;
    assert.deepEqual(result, { status: 'completed', value: 'done' });
    assert.equal(ui.history().length, 0);
    assert.equal(ui.inspectScopes().children.length, 0);
    owner.dispose();
});

it('settles navigation exactly once on synchronous finish, enter failure or cancellation during entry', async () => {
    const { ui, owner, host } = setup();
    let attempt = 0;
    let enter!: () => void, release!: () => void;
    const entering = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    ui.register({
        key: details,
        createView: () => ({
            node: host.createNode('detail'),
            onMount(session) {
                if (++attempt === 1) void session.finish(12);
            },
            async playEnterTransition() {
                if (attempt === 2) throw Error('enter failed');
                enter();
                await gate;
            },
        }),
    });
    assert.deepEqual(await ui.navigate(details, { id: '1' }), { status: 'completed', value: 12 });
    assert.equal((await ui.navigate(details, { id: '2' })).status, 'failed');
    const scope = owner.child('round');
    const opening = ui.navigate(details, { id: '3' }, { owner: scope });
    await entering;
    scope.dispose();
    assert.deepEqual(await opening, { status: 'cancelled' });
    release();
    await Promise.resolve();
    assert.deepEqual(ui.history(), []);
    assert.equal(ui.inspectScopes().children.length, 0);
    owner.dispose();
});

for (const fromMount of [true, false]) {
    it('waits to enter a covered page and plays its transition once, opened from mount=' + fromMount, async () => {
        const { ui, owner, host } = setup();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let entered = 0,
            resumed = 0,
            published = false;
        ui.register({
            key: list,
            createView: () => ({
                node: host.createNode('list'),
                onMount() {
                    if (fromMount) void ui.navigate(details, { id: 'next' });
                },
                onResume() {
                    resumed++;
                },
                async playEnterTransition() {
                    entered++;
                    await gate;
                },
            }),
        });
        ui.register({ key: details, createView: () => ({ node: host.createNode('detail'), onMount() {} }) });
        const opening = ui.navigate(list, { tab: 1 }).then((result) => {
            published = true;
            return result;
        });
        if (!fromMount) await ui.navigate(details, { id: 'next' });
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(published, false);
        assert.equal(entered, fromMount ? 0 : 1);
        assert.equal(ui.inspect().pages[0].state, 'suspended');
        assert.equal(await ui.back(), true);
        const ready = await opening;
        assert.equal(ready.status, 'ready');
        assert.equal(entered, 1);
        assert.equal(resumed, 1);
        assert.equal(ui.inspect().pages[0].state, 'active');
        assert.notEqual(ui.inspect().pages[0].timestamps.interactiveAtMs, undefined);
        owner.dispose();
        assert.deepEqual(await ready.result, { status: 'cancelled' });
    });
}

it('cancels a suspended first entrance without reopening or delivering ready', async () => {
    const { ui, owner, host } = setup();
    const pageOwner = owner.child('page');
    let entered = 0;
    ui.register({
        key: list,
        createView: () => ({
            node: host.createNode('list'),
            onMount() {
                void ui.navigate(details, { id: 'next' });
            },
            async playEnterTransition() {
                entered++;
            },
        }),
    });
    ui.register({ key: details, createView: () => ({ node: host.createNode('next'), onMount() {} }) });
    const first = ui.navigate(list, { tab: 1 }, { owner: pageOwner });
    await new Promise<void>((resolve) => setImmediate(resolve));
    pageOwner.dispose();
    assert.deepEqual(await first, { status: 'cancelled' });
    assert.equal(entered, 0);
    assert.equal(ui.history().length, 1);
    owner.dispose();
});

it('accepts only scoped link names and decoded payloads before lazy loading or mutating history', async () => {
    const { ui, owner, host } = setup();
    const player = owner.child('player');
    let loads = 0;
    ui.registerBundleLoader('demo.', async () => {
        loads++;
        ui.register({ key: details, createView: () => ({ node: host.createNode('detail'), onMount() {} }) });
    });
    const decode = (input: unknown) => {
        if (typeof input !== 'string' || !/^\d+$/.test(input)) throw Error('invalid');
        return { id: input };
    };
    const link = ui.registerLink('details', details, decode, player);
    assert.throws(() => ui.registerLink('details', details, decode, owner), { code: 'FORGE_UI_LINK_INVALID' });
    assert.equal((await ui.openLink(details.id, '5')).status, 'failed');
    assert.equal((await ui.openLink('details', 'bad')).status, 'failed');
    assert.equal(loads, 0);
    assert.deepEqual(ui.history(), []);
    const opened = await ui.openLink('details', '12');
    assert.equal(opened.status, 'ready');
    assert.equal(ui.history(details)[0].params.id, '12');
    assert.equal(loads, 1);
    player.dispose();
    assert.equal((await opened.result).status, 'cancelled');
    assert.equal((await ui.openLink('details', '5')).status, 'failed');
    const next = ui.registerLink('details', details, decode, owner);
    link.dispose();
    const second = await ui.openLink('details', '7');
    assert.equal(second.status, 'ready');
    next.dispose();
    assert.equal((await ui.openLink('details', '7')).status, 'failed');
    owner.dispose();
    assert.equal((await second.result).status, 'cancelled');
});

it('runs typed steps consecutively and rejects competing requests in an exclusive group', async () => {
    const { ui, owner, host } = setup();
    const events: string[] = [];
    let accept!: () => void;
    let showed!: () => void;
    const mounted = new Promise<void>((resolve) => {
        showed = resolve;
    });
    ui.register({
        key: choice,
        createView: () => ({
            node: host.createNode('choice'),
            onMount(session) {
                events.push(session.params);
                accept = () => {
                    void session.finish(true);
                };
                if (session.params === 'first') showed();
                else accept();
            },
        }),
    });
    ui.register({
        key: prize,
        createView: () => ({
            node: host.createNode('prize'),
            onMount(session) {
                events.push('prize');
                void session.finish(8);
            },
        }),
    });
    const group = { owner, exclusiveGroup: 'welcome' };
    const sequence = ui.sequence([popupStep(choice, 'first'), popupStep(prize)], group);
    await mounted;
    const late = ui.enqueuePopup(choice, 'late', { priority: 100 });
    assert.deepEqual(await ui.sequence([popupStep(prize)], group), { status: 'cancelled' });
    accept();
    const result: OpenResult<readonly [boolean, number]> = await sequence;
    assert.deepEqual(result, { status: 'completed', value: [true, 8] });
    assert.equal((await late).status, 'completed');
    assert.deepEqual(events, ['first', 'prize', 'late']);
    assert.deepEqual(await ui.sequence([popupStep(prize)], group), { status: 'completed', value: [8] });
    assert.deepEqual(await ui.sequence([]), { status: 'completed', value: [] });
    owner.dispose();
});

it('releases queued and active groups on cancellation and stops on failed or cancelled steps', async () => {
    const { ui, owner, host } = setup();
    let shows = 0;
    let ready!: () => void;
    const mounted = new Promise<void>((resolve) => {
        ready = resolve;
    });
    ui.register({
        key: choice,
        createView: () => ({
            node: host.createNode('choice'),
            onMount(session) {
                shows++;
                if (session.params === 'cancel') void session.cancel();
                if (session.params === 'hold') ready();
                if (session.params === 'ok') void session.finish(false);
            },
        }),
    });
    const active = owner.child('A');
    const queued = owner.child('B');
    const first = ui.sequence([popupStep(choice, 'hold'), popupStep(choice, 'ok')], {
        owner: active,
        exclusiveGroup: 'one',
    });
    await mounted;
    const second = ui.sequence([popupStep(choice, 'hold')], { owner: queued, exclusiveGroup: 'two' });
    queued.dispose();
    assert.deepEqual(await second, { status: 'cancelled' });
    active.dispose();
    const next = ui.sequence([popupStep(choice, 'ok')], { exclusiveGroup: 'one' });
    assert.deepEqual(await first, { status: 'cancelled' });
    assert.deepEqual(await next, { status: 'completed', value: [false] });
    assert.equal(
        (await ui.sequence([popupStep(prize), popupStep(choice, 'ok')], { exclusiveGroup: 'two' })).status,
        'failed',
    );
    assert.deepEqual(await ui.sequence([popupStep(choice, 'cancel'), popupStep(choice, 'ok')]), {
        status: 'cancelled',
    });
    assert.equal(shows, 3);
    assert.equal(ui.inspectScopes().children.length, 0);
    owner.dispose();
});

it('uses the same popup stack for confirmations and distinguishes decline, cancellation and host failure', async () => {
    const owner = new Scope('app');
    const host = createMemoryNodeHost();
    const assets = owner.own(
        new AssetCache({
            load: async () => {
                throw Error('unused');
            },
            release() {},
        }),
    );
    let accept!: () => Promise<void>;
    const ui = owner.own(
        new UIManager({
            host,
            rootNode: host.createNode('root'),
            assets,
            clock: new SystemClockDriver(),
            createConfirmation: () => ({
                node: host.createNode('dialog'),
                onMount(session) {
                    if (session.params.message === 'fail') throw Error('dialog unavailable');
                    if (session.params.message === 'confirm') {
                        assert.equal(session.params.title, 'title');
                        assert.equal(session.params.accept, 'yes');
                        assert.equal(session.params.cancel, 'no');
                    }
                    accept = () => session.finish(true);
                },
            }),
        }),
    );
    const yes = ui.confirm('confirm', { owner, title: 'title', accept: 'yes', cancel: 'no' });
    await accept();
    assert.equal(await yes, true);
    const declined = ui.confirm('back', { owner });
    assert.equal(await ui.back(), true);
    assert.equal(await declined, false);
    const page = owner.child('page');
    const closed = ui.confirm('leave', { owner: page });
    page.dispose();
    assert.equal(await closed, false);
    await assert.rejects(ui.confirm('fail', { owner }), /dialog unavailable/);
    assert.equal(ui.inspectScopes().children.length, 0);
    owner.dispose();
});
