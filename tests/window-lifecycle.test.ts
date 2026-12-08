import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, defineViewKey } from '@forge/contracts';
import { Scope, SystemClockDriver } from '@forge/core';
import { UIManager } from '../assets/forge/runtime/ui-manager';
import { AssetCache } from '../assets/forge/runtime/asset-cache';
import { AndroidBackRouter } from '../assets/forge/runtime/native-events';
import { VirtualListEngine } from '../assets/forge/runtime/virtual-list';
import { normalizeLayout, VirtualListGeometry } from '../assets/forge/runtime/virtual-list-layout';
import { NodePool, SpriteSlotBinder } from '../assets/forge/runtime/sprite-slot';
import { FeedbackController, FlyRewardLayer, ToastQueue } from '../assets/forge/runtime/overlays';
import { CutoutFocusController } from '../assets/forge/runtime/guide-cutout';
import { createMemoryNodeHost, MockRuntimeNode } from './helpers/memory-node-host';

function setup() {
    const host = createMemoryNodeHost();
    const root = host.createNode('root');
    const assets = new AssetCache({
        load: async () => {
            throw new Error('unexpected load');
        },
        release() {},
    });
    return {
        host,
        root,
        assets,
        ui: new UIManager({ rootNode: root, host, assets, clock: new SystemClockDriver(false) }),
    };
}

it('routes back to the pending page immediately and ignores the late bundle', async () => {
    const { ui, root } = setup();
    const home = defineViewKey<void, void, 'page'>('home', 'page');
    const cold = defineViewKey<void, void, 'page'>('cold.stage', 'page');
    ui.register({ key: home, createView: () => ({ node: new MockRuntimeNode('home'), onMount() {} }) });
    const homeResult = ui.open(home);
    let loaded!: () => void;
    const gate = new Promise<void>((resolve) => {
        loaded = resolve;
    });
    ui.registerBundleLoader('cold.', () => gate);
    const opened = ui.open(cold);
    const preparing = ui.inspect().pages.at(-1);
    assert.equal(preparing?.state, 'preparing');
    const router = new AndroidBackRouter({ ui, onChannelExitConfirm: () => assert.fail('unexpected exit') });
    assert.equal(await router.dispatchBackKey(), 'popped-page');
    assert.deepEqual(await opened, { status: 'cancelled' });
    loaded();
    await gate;
    assert.deepEqual(
        ui.inspect().pages.map((page) => page.viewId),
        ['home'],
    );
    ui.dispose();
    assert.equal((await homeResult).status, 'cancelled');
    assert.equal(root.children.length, 0);
});

it('restores the previous page when its suspend hook throws', async () => {
    const { ui } = setup();
    const first = defineViewKey<void, void, 'page'>('first', 'page');
    const next = defineViewKey<void, void, 'page'>('next', 'page');
    const a = new MockRuntimeNode('first'),
        b = new MockRuntimeNode('next');
    ui.register({
        key: first,
        createView: () => ({
            node: a,
            onMount() {},
            onSuspend() {
                throw new Error('suspend');
            },
        }),
    });
    ui.register({ key: next, createView: () => ({ node: b, onMount() {} }) });
    const open = ui.open(first);
    assert.equal((await ui.open(next)).status, 'failed');
    assert.deepEqual([a.active, a.inputBlocked, b.destroyed], [true, false, true]);
    ui.dispose();
    await open;
});

it('releases each borrowed node only from its current owner', () => {
    const host = createMemoryNodeHost();
    const { isDestroyed, destroyNode, setActive, removeFromParent } = host;
    const pool = new NodePool({ isDestroyed, destroyNode, setActive, removeFromParent }, () =>
        host.createNode('pooled'),
    );
    const old = new Scope('old'),
        current = new Scope('current');
    const node = pool.acquire(old);
    pool.release(node);
    assert.equal(pool.acquire(current), node);
    old.dispose();
    assert.equal(node.active, true);
    current.dispose();
    assert.equal(pool.availableCount, 1);
    pool.dispose();
});

it('renders pooled overlays with only their own presentation operations', () => {
    const host = createMemoryNodeHost(),
        container = host.createNode('overlay');
    const common = {
        createNode: host.createNode,
        destroyNode: host.destroyNode,
        isDestroyed: host.isDestroyed,
        setActive: host.setActive,
        removeFromParent: host.removeFromParent,
        appendChild: host.appendChild,
        setSize: host.setSize,
        setPosition: host.setPosition,
        setOpacity: host.setOpacity,
        setInputBlocked: host.setInputBlocked,
    };
    const toasts = new ToastQueue({ container, host: { ...common, setLabelText: host.setLabelText } });
    toasts.show('ready');
    toasts.show('ready');
    assert.equal(container.children[0].labelText, 'ready x2');
    toasts.step(2000);
    assert.equal(container.children.length, 0);
    toasts.dispose();

    const rewards = new FlyRewardLayer({
        container,
        host: { ...common, setScale: host.setScale, setSpriteAsset: host.setSpriteAsset },
    });
    let arrivals = 0;
    rewards.spawn({
        count: 1,
        worldStart: { x: 0, y: 0 },
        worldEnd: { x: 10, y: 20 },
        iconSpriteAsset: 'gold',
        onArriveEach: () => arrivals++,
    });
    const icon = container.children[0];
    assert.equal(icon.spriteAsset, 'gold');
    rewards.step(600);
    assert.deepEqual([icon.x, icon.y, arrivals, container.children.length], [10, 20, 1, 0]);
    rewards.dispose();
    assert.ok(icon.destroyed);
});

it('runs guide, flash and sprite cleanup on a target with independent host contracts', async () => {
    const host = createMemoryNodeHost(),
        target = host.createNode('target'),
        owner = new Scope();
    const {
        getActive,
        getPosition,
        getSize,
        getAnchor,
        onClick,
        isDestroyed,
        setPosition,
        getOpacity,
        setOpacity,
        setSpriteAsset,
    } = host;
    const guide = owner.own(
        new CutoutFocusController({ getActive, getPosition, getSize, getAnchor, onClick, isDestroyed }),
    );
    const clicked = guide.waitForClick(
        { key: 'target', value: target, scope: owner, isCurrent: () => true },
        { message: '', durationMs: 0 },
        owner,
    );
    assert.equal(guide.shouldBlockInputAt(0, 0), false);
    assert.equal(guide.shouldBlockInputAt(100, 100), true);
    assert.ok(target.triggerClick());
    await clicked;

    const feedback = owner.own(
        new FeedbackController({ host: { isDestroyed, getOpacity, setOpacity, getPosition, setPosition } }),
    );
    feedback.flashHit({ target, durationMs: 100 });
    assert.ok(target.opacity < 255);
    feedback.step(100);
    assert.equal(target.opacity, 255);

    const assets = owner.own(
        new AssetCache({
            load: async () => {
                throw Error('offline');
            },
            release() {},
        }),
    );
    const slot = owner.own(new SpriteSlotBinder({ isDestroyed, setSpriteAsset }, target, assets, 'placeholder'));
    slot.bind(defineAssetKey('icon', 'test', 'icon', 'SpriteFrame'), owner);
    await assets.whenIdle();
    assert.equal(target.spriteAsset, 'placeholder');
    owner.dispose();
});

it('skips resident slot writes within one scroll range and clamps the content node after shrinking', () => {
    const host = createMemoryNodeHost(),
        owner = new Scope('list');
    const viewport = host.createNode('viewport'),
        content = host.createNode('content'),
        template = host.createNode('row');
    host.setSize(viewport, 100, 100);
    host.appendChild(content, template);
    let sizeWrites = 0,
        positionWrites = 0;
    const measured = {
        ...host,
        setSize(node: MockRuntimeNode, width: number, height: number) {
            if (node !== content) sizeWrites++;
            host.setSize(node, width, height);
        },
        setPosition(node: MockRuntimeNode, x: number, y: number) {
            if (node !== content) positionWrites++;
            host.setPosition(node, x, y);
        },
    };
    const list = new VirtualListEngine(measured, viewport, content).mount<number>({
        owner,
        source: { mode: 'embedded-template', templateNode: template },
        keyOf: (n) => n,
        layout: { itemWidth: 20, itemHeight: 10, overscanRows: 0 },
        maxCreatePerFrame: 0,
        bindSlot() {},
    });
    list.setItems(Array.from({ length: 100 }, (_, i) => i));
    list.scrollToOffset(1);
    sizeWrites = positionWrites = 0;
    const before = list.inspect();
    list.scrollToOffset(2);
    assert.deepEqual([sizeWrites, positionWrites, list.inspect().bindCount], [0, 0, before.bindCount]);
    list.scrollToIndex(99, 'end');
    list.setItems([3, 4], false);
    assert.deepEqual([content.y, list.inspect().scrollOffset, list.inspect().activeSlotCount], [0, 0, 2]);
    owner.dispose();
});

it('keeps physical cell sizes, spacing and scroll limits for horizontal and variable-height grids', async () => {
    const grid = new VirtualListGeometry(
        normalizeLayout({
            direction: 'horizontal',
            columns: 2,
            itemWidth: 80,
            itemHeight: 30,
            spacingX: 7,
            spacingY: 11,
            paddingLeft: 3,
            paddingRight: 5,
            paddingTop: 2,
            paddingBottom: 4,
        }),
    );
    grid.rebuild([0, 1, 2]);
    assert.deepEqual(grid.itemRect(1), { x: 3, y: -43, width: 80, height: 30 });
    assert.deepEqual(grid.itemRect(2), { x: 90, y: -2, width: 80, height: 30 });
    assert.deepEqual([grid.contentExtent, grid.crossExtent], [175, 77]);
    for (const direction of ['horizontal', 'vertical'] as const) {
        const host = createMemoryNodeHost(),
            owner = new Scope('grid');
        const viewport = host.createNode('viewport'),
            content = host.createNode('content'),
            template = host.createNode('cell');
        host.setSize(viewport, 50, 50);
        host.appendChild(content, template);
        const cells = new Map<number, MockRuntimeNode>();
        const list = new VirtualListEngine(host, viewport, content).mount<number>({
            owner,
            source: { mode: 'embedded-template', templateNode: template },
            keyOf: (_, index) => index,
            layout: {
                direction,
                columns: 2,
                itemWidth: 80,
                itemHeight: (h) => h,
                spacingX: 7,
                spacingY: 11,
                overscanRows: 1,
            },
            maxCreatePerFrame: 0,
            bindSlot(ctx) {
                cells.set(ctx.index, ctx.node);
            },
        });
        list.setItems([30, 30, 30, 30]);
        await list.whenReady();
        const rect = (index: number) => {
            const n = cells.get(index)!;
            return [n.x, Math.abs(n.y), n.width, n.height];
        };
        assert.deepEqual(rect(0), [0, 0, 80, 30]);
        assert.deepEqual(rect(1), direction === 'horizontal' ? [0, 41, 80, 30] : [87, 0, 80, 30]);
        assert.equal(list.inspect().contentExtent, direction === 'horizontal' ? 167 : 71);
        list.scrollToIndex(3, 'end');
        assert.equal(list.inspect().scrollOffset, direction === 'horizontal' ? 117 : 21);
        list.updateItem(0, 45);
        assert.deepEqual(rect(0), [0, 0, 80, 45]);
        assert.deepEqual(rect(1), direction === 'horizontal' ? [0, 56, 80, 30] : [87, 0, 80, 30]);
        assert.equal(content.height, 86);
        list.setItems([]);
        assert.equal(list.inspect().scrollOffset, 0);
        owner.dispose();
    }
});

it('passes the popup queue to the next owner while the cancelled bundle is still loading', async () => {
    const { ui } = setup();
    const first = defineViewKey<void, void, 'popup'>('cold.dialog', 'popup');
    const next = defineViewKey<void, void, 'popup'>('ready.dialog', 'popup');
    const owner = new Scope('first caller');
    let release!: () => void, mounted!: () => void;
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
        mounted = resolve;
    });
    ui.registerBundleLoader('cold.', () => pending);
    ui.register({ key: next, createView: () => ({ node: new MockRuntimeNode('ready'), onMount: mounted }) });
    const abandoned = ui.enqueuePopup(first, undefined, { owner });
    const shown = ui.enqueuePopup(next, undefined);
    owner.dispose();
    assert.deepEqual(await abandoned, { status: 'cancelled' });
    await ready;
    assert.deepEqual(
        ui.inspect().popups.map((p) => p.viewId),
        [next.id],
    );
    release();
    await ui.closeView(next);
    assert.deepEqual(await shown, { status: 'cancelled' });
    ui.dispose();
});

it('destroys a keepOne shell checked out of the pool when its new owner cancels preload', async () => {
    const { ui, assets } = setup();
    const key = defineViewKey<void, void, 'page'>('reusable', 'page');
    const asset = defineAssetKey('rows', 'res-lobby', 'data/rows', 'JsonAsset');
    let mounted!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
        mounted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const node = new MockRuntimeNode('resident');
    assets.preload = async () => {};
    ui.register({
        key,
        preloadAssets: [asset],
        cachePolicy: 'keepOne',
        createView: () => ({ node, onMount: mounted }),
    });
    const first = ui.open(key);
    await ready;
    await ui.closeView(key);
    await first;
    assert.deepEqual(ui.inspect().pooledViews, [key.id]);
    assets.preload = () => gate;
    const secondOwner = new Scope('reopen');
    const second = ui.open(key, undefined, { owner: secondOwner });
    assert.deepEqual(ui.inspect().pooledViews, []);
    secondOwner.dispose();
    assert.equal((await second).status, 'cancelled');
    assert.equal(node.destroyed, true);
    release();
    ui.dispose();
});

it('retains the interactive scene after a failed transition or a synchronous cancellation', async () => {
    const { ui } = setup();
    const home = defineViewKey<void, void, 'scene'>('home.scene', 'scene');
    const failed = defineViewKey<void, void, 'scene'>('failed.scene', 'scene');
    const cancelled = defineViewKey<void, void, 'scene'>('cancelled.scene', 'scene');
    const node = new MockRuntimeNode('home');
    const incomplete = new MockRuntimeNode('incomplete');
    ui.register({ key: home, createView: () => ({ node, onMount() {} }) });
    ui.register({
        key: failed,
        createView: () => ({
            node: incomplete,
            onMount() {},
            async playEnterTransition() {
                throw Error('enter failed');
            },
        }),
    });
    ui.register({
        key: cancelled,
        createView: () => ({
            node: new MockRuntimeNode('cancel'),
            onMount(session) {
                void session.cancel();
            },
        }),
    });
    const homeResult = ui.open(home);
    assert.equal((await ui.open(failed)).status, 'failed');
    assert.equal((await ui.open(cancelled)).status, 'cancelled');
    assert.deepEqual(
        [
            ui.inspect().scene?.viewId,
            ui.inspect().pendingScene,
            node.destroyed,
            node.inputBlocked,
            incomplete.destroyed,
        ],
        [home.id, null, false, false, true],
    );
    ui.dispose();
    assert.equal((await homeResult).status, 'cancelled');
});

it('supersedes an entering scene and disposes all owned requests even if their transitions finish late', async () => {
    const { ui } = setup();
    const home = defineViewKey<void, void, 'scene'>('first.scene', 'scene');
    const slow = defineViewKey<void, void, 'scene'>('slow.scene', 'scene');
    const next = defineViewKey<void, void, 'scene'>('last.scene', 'scene');
    const a = new MockRuntimeNode('a');
    const b = new MockRuntimeNode('b');
    let end!: () => void;
    const animating = new Promise<void>((resolve) => {
        end = resolve;
    });
    ui.register({ key: home, createView: () => ({ node: a, onMount() {} }) });
    ui.register({ key: slow, createView: () => ({ node: b, onMount() {}, playEnterTransition: () => animating }) });
    ui.register({ key: next, createView: () => ({ node: new MockRuntimeNode('c'), onMount() {} }) });
    const first = ui.open(home),
        candidate = ui.open(slow);
    assert.deepEqual(
        [ui.inspect().scene?.viewId, ui.inspect().pendingScene?.viewId, a.inputBlocked],
        [home.id, slow.id, true],
    );
    const replacement = ui.open(next);
    assert.equal((await candidate).status, 'cancelled');
    assert.equal((await first).status, 'cancelled');
    end();
    await animating;
    assert.deepEqual(
        [ui.inspect().scene?.viewId, ui.inspect().pendingScene, a.destroyed, b.destroyed],
        [next.id, null, true, true],
    );
    ui.dispose();
    await replacement;
});

it('closes both the committed scene and its entering replacement on manager disposal', async () => {
    const { ui, root } = setup();
    const home = defineViewKey<void, void, 'scene'>('old', 'scene');
    const next = defineViewKey<void, void, 'scene'>('candidate', 'scene');
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
        release = resolve;
    });
    const a = new MockRuntimeNode('old'),
        b = new MockRuntimeNode('candidate');
    ui.register({ key: home, createView: () => ({ node: a, onMount() {} }) });
    ui.register({ key: next, createView: () => ({ node: b, onMount() {}, playEnterTransition: () => waiting }) });
    const requests = [ui.open(home), ui.open(next)];
    ui.dispose();
    assert.deepEqual(await Promise.all(requests), [{ status: 'cancelled' }, { status: 'cancelled' }]);
    release();
    await waiting;
    assert.deepEqual(
        [a.destroyed, b.destroyed, root.children.length, ui.inspect().scene, ui.inspect().pendingScene],
        [true, true, 0, null, null],
    );
});
