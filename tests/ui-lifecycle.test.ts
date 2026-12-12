import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineViewKey, type ScopeContract } from '@forge/contracts';
import { Scope, SystemClockDriver, effect } from '@forge/core';
import { AssetCache } from '../assets/forge/runtime/asset-cache';
import { CutoutFocusController, GuideRunner, GuideTargetRegistry } from '../assets/forge/runtime/guide';
import { FeedbackController, FlyRewardLayer, ToastQueue } from '../assets/forge/runtime/overlays';
import { UIManager } from '../assets/forge/runtime/ui-manager';
import { viewportInvalidator } from '../assets/forge/runtime/viewport-layout';
import { VirtualListEngine } from '../assets/forge/runtime/virtual-list';
import { normalizeLayout, VirtualListGeometry } from '../assets/forge/runtime/virtual-list-layout';
import { createMemoryNodeHost, MockRuntimeNode } from './helpers/memory-node-host';

function setup() {
    const host = createMemoryNodeHost();
    const rootNode = host.createNode('root');
    const assets = new AssetCache({
        load: async () => {
            throw new Error('unexpected load');
        },
        release() {},
    });
    const ui = new UIManager({
        rootNode,
        host,
        assets,
        clock: new SystemClockDriver(),
        onError() {
            throw new Error('reporter failed');
        },
    });
    return { ui, host, rootNode };
}

it('rolls back a partially mounted popup even if the error hook fails or the caller cancels synchronously', async () => {
    for (const cancel of [false, true]) {
        const { ui, host, rootNode } = setup();
        const owner = new Scope();
        const key = defineViewKey<void, void, 'popup'>('mount', 'popup');
        const node = host.createNode('popup');
        let cleanups = 0;
        const append = host.appendChild;
        host.appendChild = (parent, child) => {
            append(parent, child);
            if (child !== node) return;
            if (cancel) owner.dispose();
            else throw new Error('append failed');
        };
        ui.register({
            key,
            createView(_prefab, scope) {
                scope.onDispose(() => {
                    cleanups++;
                });
                return { node, onMount: () => assert.fail('must not mount') };
            },
        });
        const result = await ui.open(key, undefined, { owner });
        assert.equal(result.status, cancel ? 'cancelled' : 'failed');
        if (result.status === 'failed') assert.match(String(result.error), /append failed/);
        assert.deepEqual([node.destroyed, cleanups, owner.inspect().cleanupCount], [true, 1, 0]);
        assert.deepEqual(
            rootNode.children.flatMap((layer) => layer.children),
            [],
        );
        assert.equal(ui.stack().popups.length, 0);
        ui.dispose();
        owner.dispose();
    }
});

it('queues behind direct popup preparation and resumes on failure or cancellation', async () => {
    for (const cancel of [false, true]) {
        const { ui, host } = setup();
        const direct = defineViewKey<void, void, 'popup'>('direct', 'popup');
        const queued = defineViewKey<void, void, 'popup'>('queued', 'popup');
        let reject!: (reason: unknown) => void;
        const gate = new Promise<never>((_, fail) => {
            reject = fail;
        });
        let mounted = 0;
        ui.register({ key: direct, prepare: () => gate, createView: () => assert.fail('not prepared') });
        ui.register({
            key: queued,
            createView: () => ({
                node: host.createNode('queued'),
                onMount() {
                    mounted++;
                },
            }),
        });
        const pending = ui.open(direct);
        const next = ui.enqueuePopup(queued, undefined);
        assert.deepEqual([ui.stack().queuedPopups, mounted], [1, 0]);
        if (cancel) await ui.closeTop();
        else reject(new Error('offline'));
        assert.equal((await pending).status, cancel ? 'cancelled' : 'failed');
        assert.deepEqual([ui.stack().queuedPopups, mounted], [0, 1]);
        ui.dispose();
        if (cancel) reject(new Error('late failure'));
        assert.equal((await next).status, 'cancelled');
        assert.deepEqual(ui.stack(), ui.inspect());
    }
});

it('keeps priority and FIFO order even if a stack observer fails', async () => {
    const { ui, host } = setup();
    const owner = new Scope();
    const shown: number[] = [];
    const direct = defineViewKey<void, void, 'popup'>('blocking', 'popup');
    const queued = defineViewKey<number, void, 'popup'>('priority', 'popup');
    ui.register({ key: direct, createView: () => ({ node: host.createNode('direct'), onMount() {} }) });
    ui.register({
        key: queued,
        createView: () => ({
            node: host.createNode('queued'),
            onMount(session) {
                shown.push(session.params);
                void session.finish();
            },
        }),
    });
    effect(() => {
        if (ui.stack().popups.length) throw Error('observer');
    }, owner);
    const blocking = ui.open(direct);
    const waiting = [0, 2, 2, 1, 0].map((priority, i) => ui.enqueuePopup(queued, i, { priority }));
    await ui.closeView(direct);
    await blocking;
    const results = await Promise.all(waiting);
    assert.ok(results.every((result) => result.status === 'completed'));
    assert.deepEqual(shown, [1, 2, 3, 0, 4]);
    ui.dispose();
    owner.dispose();
});

it('releases guide waiters when the registry ends and hides aborted cutouts', async () => {
    const owner = new Scope();
    const registry = new GuideTargetRegistry<MockRuntimeNode>();
    const pending = ['a', 'a', 'b'].map((key) => registry.wait(key, owner));
    const host = createMemoryNodeHost();
    const guide = new CutoutFocusController(host);
    const target = host.createNode('button');
    registry.register('button', target, owner);
    const click = guide.waitForClick(registry.get('button')!, { message: 'click' }, owner);
    registry.dispose();
    for (const waiter of pending) await assert.rejects(waiter, /FORGE_GUIDE_DISPOSED/);
    await assert.rejects(registry.wait('late', owner), /FORGE_GUIDE_DISPOSED/);
    await assert.rejects(click, /FORGE_GUIDE_TARGET_LOST/);
    assert.deepEqual(registry.inspect(), { targets: 0, waiters: 0 });
    assert.deepEqual(
        [owner.inspect().cleanupCount, guide.isVisible, guide.shouldBlockInputAt(20, 20)],
        [0, false, false],
    );
    assert.equal(target.triggerClick(), false);
    guide.dispose();
    owner.dispose();
});

it('honours skip and deadlines while a class-based guide step drains guarded work', async () => {
    for (const skip of [true, false]) {
        let time = 0;
        let fire!: () => void;
        const clock = new SystemClockDriver(false, () => time);
        clock.wake = (fn) => {
            fire = fn;
            return () => {};
        };
        let release!: () => void;
        const background = new Promise<void>((resolve) => {
            release = resolve;
        });
        const owner = new Scope();
        const guide = new GuideRunner({ clock });
        class Step {
            readonly id = 'wait';
            readonly timeoutMs = 10;
            run({ scope }: { scope: ScopeContract }) {
                void scope.guardAsync(background).catch(() => {});
            }
        }
        const run = guide.start({ id: 'try', version: 1, steps: [new Step()], allowSkip: true }, owner);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(run.inspect().state, 'draining');
        if (skip) {
            run.skip();
            assert.deepEqual(await run.result, { status: 'skipped' });
        } else {
            time = 10;
            fire();
            await assert.rejects(run.result, /FORGE_GUIDE_TIMEOUT/);
        }
        assert.equal(guide.isBusy, false);
        release();
        await owner.whenSettled();
        owner.dispose();
    }
});

it('avoids reprocessing rewards spawned from completion and releases nodes after callback errors', () => {
    const host = createMemoryNodeHost();
    const container = host.createNode('rewards');
    const layer = new FlyRewardLayer({ host, container });
    const single = { worldStart: { x: 0, y: 0 }, worldEnd: { x: 20, y: 30 }, count: 1 };
    layer.spawn({
        ...single,
        iconSpriteAsset: 'old',
        onComplete: () => {
            layer.spawn(single);
        },
    });
    layer.step(1000);
    assert.equal(layer.inspect().activeCount, 1);
    assert.equal(container.children[0].spriteAsset, null);
    layer.skipAll();
    let complete = 0;
    assert.equal(layer.spawn({ ...single, count: 0.5, onComplete: () => complete++ }), 0);
    layer.spawn({
        ...single,
        count: 3,
        onArriveEach() {
            throw Error('callback');
        },
        onComplete: () => complete++,
    });
    assert.throws(() => layer.step(1000), /callback/);
    assert.deepEqual([complete, container.children.length, layer.inspect().batchCount], [2, 0, 0]);
    layer.dispose();
});

it('compacts short lived toast slots and detaches shake ownership on stage destruction', () => {
    const host = createMemoryNodeHost();
    const container = host.createNode('overlay');
    const toasts = new ToastQueue({ host, container, maxVisible: 2, stackSpacingY: 20, floatDistance: 0 });
    toasts.show('long', { durationMs: 3000 });
    toasts.show('brief', { durationMs: 250 });
    toasts.step(200);
    assert.equal(container.children[0].y, 20);
    toasts.step(100);
    assert.equal(container.children[0].y, 0);
    toasts.dispose();
    const owner = new Scope();
    const feedback = new FeedbackController({ host, cameraOrStageRoot: container });
    feedback.shakeScreen({ amplitude: 10, durationMs: 200, owner });
    host.destroyNode(container);
    feedback.step(10);
    assert.equal(owner.inspect().cleanupCount, 0);
    feedback.dispose();
    owner.dispose();
});

it('allows synchronous viewport schedulers to invalidate repeatedly without a stale cancellation handle', () => {
    const owner = new Scope();
    let draws = 0;
    const invalidate = viewportInvalidator(
        owner,
        (flush) => {
            flush();
            return () => assert.fail('already flushed');
        },
        () => {
            draws++;
        },
    );
    invalidate();
    invalidate();
    owner.dispose();
    invalidate();
    assert.equal(draws, 2);
});

it('matches linear layout across viewport boundaries, incomplete rows and height changes', () => {
    for (const horizontal of [true, false]) {
        for (const variable of [true, false]) {
            for (const columns of [1, 3]) {
                const grid = new VirtualListGeometry(
                    normalizeLayout<number>({
                        direction: horizontal ? 'horizontal' : 'vertical',
                        itemWidth: 19,
                        itemHeight: variable ? (item) => item : 11,
                        paddingTop: 3,
                        paddingLeft: 5,
                        paddingBottom: 7,
                        paddingRight: 9,
                        spacingX: 2,
                        spacingY: 4,
                        columns,
                    }),
                );
                const heights = Array.from({ length: 29 }, (_, i) => (variable ? 4 + (i % 11) : 11));
                grid.rebuild(heights);
                const check = () => {
                    const starts: number[] = [],
                        ends: number[] = [];
                    let main = horizontal ? 5 : 3;
                    let cross = 0;
                    for (let first = 0; first < heights.length; first += columns) {
                        starts.push(main);
                        const row = heights.slice(first, first + columns);
                        let cursor = horizontal ? 3 : 5;
                        for (let j = 0; j < row.length; j++) {
                            const x = horizontal ? main : cursor,
                                y = -(horizontal ? cursor : main);
                            assert.deepEqual(grid.itemRect(first + j), { x, y, width: 19, height: row[j] });
                            assert.equal(
                                grid.alignedOffset(first + j, 30, 'end'),
                                main + (horizontal ? 19 : row[j]) - 30,
                            );
                            cursor += horizontal ? row[j] + 4 : 21;
                        }
                        cross = Math.max(cross, cursor + (horizontal ? 7 - 4 : 9 - 2));
                        main += horizontal ? 19 : Math.max(...row);
                        ends.push(main);
                        main += horizontal ? 2 : 4;
                    }
                    assert.equal(grid.crossExtent, cross);
                    assert.equal(grid.contentExtent, main + (horizontal ? 9 - 2 : 7 - 4));
                    for (let pos = 0; pos <= grid.contentExtent; pos++) {
                        const first = ends.findIndex((end) => end >= pos);
                        const lo = first === -1 ? starts.length - 1 : first;
                        const hi = Math.max(lo, starts.filter((start) => start <= pos + 14).length - 1);
                        assert.equal(grid.firstVisibleRow(pos), lo);
                        assert.equal(grid.lastVisibleRow(pos + 14, lo), hi);
                    }
                };
                check();
                if (variable)
                    for (const index of [5, 28, 0, 5, 28]) {
                        heights[index] = heights[index] > 25 ? 1 : 40;
                        grid.updateHeight(index, heights[index]);
                        check();
                    }
                grid.rebuild([]);
                assert.deepEqual([grid.rowCount, grid.lastVisibleRow(0, 0)], [0, -1]);
                assert.equal(grid.contentExtent, horizontal ? 14 : 10);
            }
        }
    }
});

it('keeps scrolling proportional to entering rows, preserves rebinds and rejects partial data', () => {
    const owner = new Scope();
    const host = createMemoryNodeHost();
    const content = host.createNode('content'),
        viewport = host.createNode('viewport');
    host.appendChild(content, host.createNode('template'));
    let writes = 0,
        measurements = 0;
    const setSize = host.setSize;
    host.setSize = (node, w, h) => {
        if (node !== content) writes++;
        setSize(node, w, h);
    };
    const values = Array.from({ length: 100 }, (_, id) => ({ id, h: 10 }));
    const list = new VirtualListEngine(host, viewport, content).mount<{ id: number; h: number }>({
        owner,
        source: { mode: 'embedded-template' },
        layout: {
            itemWidth: 10,
            itemHeight: ({ h }) => {
                measurements++;
                return h;
            },
            overscanRows: 0,
        },
        keyOf: ({ id }) => id,
        maxCreatePerFrame: 0,
        bindSlot({ node, data, index }) {
            node.labelText = index + '/' + data.id;
        },
    });
    list.setItems(values);
    list.scrollToOffset(1);
    writes = measurements = 0;
    list.scrollToOffset(11);
    assert.equal(writes, 1);
    list.setViewportSize(75);
    assert.equal(measurements, 0);
    list.setItems(values.slice().reverse());
    assert.ok(content.children.some((cell) => cell.active && cell.labelText === '1/98'));
    assert.throws(() => list.setItems([{ id: 0, h: NaN }]), /FORGE_VIRTUAL_LIST_LAYOUT/);
    assert.throws(() => list.updateItem(0, { id: 99, h: 0 }), /FORGE_VIRTUAL_LIST_LAYOUT/);
    assert.deepEqual([list.count, list.inspect().contentExtent], [100, 1000]);
    owner.dispose();
    assert.throws(() => list.setViewportSize(99), /FORGE_SCOPE_DISPOSED/);
});

it('unwinds failed virtual list initialisation, including the half-created slot', async () => {
    const owner = new Scope();
    const host = createMemoryNodeHost();
    const content = host.createNode('content'),
        viewport = host.createNode('viewport');
    const engine = new VirtualListEngine(host, viewport, content);
    const options = {
        owner,
        source: { mode: 'embedded-template' as const },
        layout: { itemWidth: 10, itemHeight: 10 },
        keyOf: (id: number) => id,
        maxCreatePerFrame: 0,
        bindSlot() {},
    };
    assert.throws(() => engine.mount(options), /TEMPLATE_MISSING/);
    const template = host.createNode('template');
    host.appendChild(content, template);
    const list = engine.mount({
        ...options,
        initSlot(_node, index) {
            if (index === 1) throw Error('init');
        },
    });
    await assert.rejects(list.whenReady(), /init/);
    assert.deepEqual(content.children, [template]);
    assert.equal(owner.inspect().children.length, 0);
    assert.equal(viewport.triggerDrag(0, 10), false);
    owner.dispose();
});
