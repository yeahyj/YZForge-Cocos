import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Scope, SystemClockDriver } from '@forge/core';
import type { ScopeContract } from '@forge/contracts';
import { GuideRunner } from '../assets/forge/runtime/guide';
import { FlyRewardLayer } from '../assets/forge/runtime/overlays';
import { VirtualListEngine } from '../assets/forge/runtime/virtual-list';
import { createMemoryNodeHost } from './helpers/memory-node-host';

it('updates sibling data and listeners when a batch bind fails before them', async () => {
    const host = createMemoryNodeHost(),
        owner = new Scope(),
        content = host.createNode('content');
    const clicked: string[] = [];
    host.appendChild(content, host.createNode('template'));
    const list = new VirtualListEngine(host, host.createNode('view'), content).mount<{ id: number; value: string }>({
        owner,
        source: { mode: 'embedded-template' },
        layout: { itemWidth: 100, itemHeight: 80, overscanRows: 0 },
        keyOf: (row) => row.id,
        bindSlot({ data, node, scope }) {
            if (!data.value) throw Error('bind');
            node.labelText = data.value;
            scope.onDispose(node.addClickListener(() => clicked.push(data.value)));
        },
    });
    await list.whenReady();
    const rows = (first: string, second: string) => [
        { id: 1, value: first },
        { id: 2, value: second },
        { id: 3, value: 'C' },
    ];
    list.setItems(rows('A1', 'B1'));
    assert.throws(() => list.setItems(rows('', 'B2')), /bind/);
    list.updateItem(0, { id: 1, value: 'A2' });
    list.scrollToOffset(1);
    const visible = content.children.filter((n) => n.active);
    assert.deepEqual(visible.map((n) => n.labelText).sort(), ['A2', 'B2']);
    for (const node of visible) node.triggerClick();
    assert.deepEqual(clicked.sort(), ['A2', 'B2']);
    owner.dispose();
});

it('keeps virtual keys, data and listeners together when the old scope fails to dispose', async () => {
    for (const nextId of [1, 2]) {
        const host = createMemoryNodeHost(),
            owner = new Scope(),
            content = host.createNode('content');
        host.appendChild(content, host.createNode('template'));
        const clicks: string[] = [];
        const list = new VirtualListEngine(host, host.createNode('view'), content).mount<{ id: number; value: string }>(
            {
                owner,
                source: { mode: 'embedded-template' },
                layout: { itemWidth: 100, itemHeight: 80, overscanRows: 0 },
                keyOf: (row) => row.id,
                bindSlot({ data, key, scope, node }) {
                    assert.equal(key, data.id);
                    node.labelText = data.value;
                    scope.onDispose(node.addClickListener(() => clicks.push(data.value)));
                    if (data.value === 'old')
                        scope.onDispose(() => {
                            throw Error('cleanup');
                        });
                },
            },
        );
        await list.whenReady();
        list.setItems([{ id: 1, value: 'old' }]);
        const slots = list.inspect().residentSlotCount;
        assert.throws(() => list.updateItem(0, { id: nextId, value: 'new' }), { code: 'FORGE_SCOPE_DISPOSE_FAILED' });
        list.scrollToOffset(0);
        for (const node of content.children.filter((n) => n.active)) node.triggerClick();
        assert.deepEqual(clicks, ['new']);
        list.refresh();
        assert.deepEqual(
            content.children.filter((n) => n.active).map((n) => n.labelText),
            ['new'],
        );
        assert.equal(list.inspect().residentSlotCount, slots);
        owner.dispose();
    }
});

it('rebinds a visible slot after a failed same-key update without a manual refresh', async () => {
    const host = createMemoryNodeHost();
    const owner = new Scope();
    const content = host.createNode('content');
    host.appendChild(content, host.createNode('template'));
    const list = new VirtualListEngine(host, host.createNode('view'), content).mount<{ id: number; value: string }>({
        owner,
        source: { mode: 'embedded-template' },
        layout: { itemWidth: 100, itemHeight: 80, overscanRows: 0 },
        keyOf: ({ id }) => id,
        bindSlot({ data, node }) {
            if (!data.value) throw Error('bind');
            node.labelText = data.value;
        },
    });
    await list.whenReady();
    list.setItems([
        { id: 1, value: 'one' },
        { id: 2, value: 'two' },
        { id: 3, value: 'three' },
    ]);
    const active = () =>
        content.children
            .filter((node) => node.active)
            .map((node) => node.labelText)
            .sort();
    assert.deepEqual(active(), ['one', 'two']);
    assert.throws(() => list.updateItem(0, { id: 1, value: '' }), /bind/);
    assert.deepEqual(active(), ['two']);
    const before = list.inspect();
    list.updateItem(2, { id: 3, value: 'offscreen' });
    assert.equal(list.inspect().bindCount, before.bindCount);
    list.updateItem(0, { id: 1, value: 'retry' });
    assert.deepEqual(active(), ['retry', 'two']);
    assert.equal(list.inspect().residentSlotCount, before.residentSlotCount);
    assert.equal(list.inspect().bindCount, before.bindCount + 1);
    owner.dispose();
});

it('detaches expired guide listeners before the same clock notification reaches the step', async () => {
    let time = 0;
    const clock = new SystemClockDriver(false, () => time);
    const owner = new Scope();
    const guide = new GuideRunner({ clock });
    let updates = 0;
    let active!: ScopeContract;
    const handle = guide.start(
        {
            id: 'clock',
            version: 1,
            steps: [
                {
                    id: 'wait',
                    timeoutMs: 10,
                    run({ scope }) {
                        active = scope;
                        scope.listen(
                            (handler) => clock.onStateChange(handler),
                            () => updates++,
                        );
                        return new Promise<void>(() => {});
                    },
                },
            ],
        },
        owner,
    );
    const result = assert.rejects(handle.result, /FORGE_GUIDE_TIMEOUT/);
    await Promise.resolve();
    time = 12;
    clock.setBackground(true);
    const atExpiry = [active.disposed, updates];
    await result;
    assert.deepEqual(atExpiry, [true, 0]);
    assert.equal(guide.isBusy, false);
    owner.dispose();
});

const flight = { worldStart: { x: 0, y: 0 }, worldEnd: { x: 100, y: 100 }, count: 1 };

it('does not move or release a reused icon when the moving target skips and replaces the batch', () => {
    for (const durationMs of [100, 500]) {
        const host = createMemoryNodeHost();
        const container = host.createNode('container');
        const layer = new FlyRewardLayer({ host, container });
        const completed: string[] = [];
        layer.spawn({
            ...flight,
            durationMs,
            worldEnd() {
                layer.skipAll();
                layer.spawn({ ...flight, worldStart: { x: 3, y: 7 }, onComplete: () => completed.push('new') });
                return flight.worldEnd;
            },
            onComplete: () => completed.push('old'),
        });
        const icon = container.children[0];
        layer.step(100);
        assert.deepEqual(completed, ['old']);
        assert.deepEqual(layer.inspect(), { activeCount: 1, idlePooledCount: 0, batchCount: 1 });
        assert.equal(container.children[0], icon);
        assert.deepEqual([icon.x, icon.y, icon.scaleX], [3, 7, 1]);
        layer.spawn(flight);
        assert.equal(new Set(container.children).size, 2);
        layer.step(1000);
        assert.deepEqual(completed, ['old', 'new']);
        layer.dispose();
    }
});

it('rolls back a partially mounted batch if the host cannot read its original sprite', () => {
    const host = createMemoryNodeHost();
    const container = host.createNode('container');
    const layer = new FlyRewardLayer({ host, container });
    layer.spawn(flight);
    const first = container.children[0];
    let reads = 0;
    host.getSpriteAsset = (node) => {
        if (++reads === 2) throw Error('read sprite');
        return node.spriteAsset;
    };
    assert.throws(
        () =>
            layer.spawn({ ...flight, count: 3, iconSpriteAsset: 'gem', onComplete: () => assert.fail('failed batch') }),
        /read sprite/,
    );
    assert.deepEqual(container.children, [first]);
    assert.deepEqual(layer.inspect(), { activeCount: 1, idlePooledCount: 2, batchCount: 1 });
    layer.skipAll();
    layer.dispose();
});

it('releases all arriving icons and completes batches after one parking failure', () => {
    for (const finish of ['step', 'skip', 'dispose']) {
        const host = createMemoryNodeHost();
        const container = host.createNode('container');
        const layer = new FlyRewardLayer({ host, container });
        const callbacks: string[] = [];
        layer.spawn({
            ...flight,
            count: 3,
            onArriveEach: (index) => callbacks.push(String(index)),
            onComplete: () => callbacks.push('done'),
        });
        const icons = container.children.slice();
        const park = host.setScale;
        host.setScale = () => {
            host.setScale = park;
            throw Error('park');
        };
        assert.throws(() => {
            if (finish === 'step') layer.step(1000);
            else if (finish === 'skip') layer.skipAll();
            else layer.dispose();
        }, /park/);
        assert.deepEqual(callbacks, finish === 'dispose' ? [] : ['0', '1', '2', 'done']);
        assert.deepEqual(
            [layer.inspect().activeCount, layer.inspect().batchCount, container.children.length],
            [0, 0, 0],
        );
        layer.dispose();
        assert.ok(icons.every((icon) => icon.destroyed));
    }
});

it('preserves earlier arrivals when a later moving target throws during the same frame', () => {
    const host = createMemoryNodeHost();
    const container = host.createNode('container');
    const layer = new FlyRewardLayer({ host, container });
    const arrivals: string[] = [];
    layer.spawn({ ...flight, durationMs: 100, onComplete: () => arrivals.push('first') });
    layer.spawn({ ...flight, durationMs: 500, onComplete: () => arrivals.push('second') });
    layer.spawn({
        ...flight,
        worldEnd() {
            throw Error('lost target');
        },
        onComplete: () => arrivals.push('third'),
    });
    assert.throws(() => layer.step(120), /lost target/);
    layer.skipAll();
    assert.deepEqual(arrivals, ['first', 'second', 'third']);
    assert.equal(container.children.length, 0);
    assert.equal(layer.inspect().batchCount, 0);
    layer.dispose();
});

it('restores the factory sprite after a temporary override even on a write-only host', () => {
    for (const writeOnly of [false, true]) {
        const host = createMemoryNodeHost();
        if (writeOnly) delete host.getSpriteAsset;
        const container = host.createNode('container');
        const sprite = { id: 'default' };
        const layer = new FlyRewardLayer({
            host,
            container,
            createIconNode() {
                const node = host.createNode('reward');
                host.setSpriteAsset(node, sprite);
                return node;
            },
        });
        layer.spawn(flight);
        const node = container.children[0];
        assert.equal(node.spriteAsset, sprite);
        layer.skipAll();
        layer.spawn({ ...flight, iconSpriteAsset: 'gem' });
        assert.equal(container.children[0], node);
        assert.equal(node.spriteAsset, 'gem');
        layer.step(1000);
        layer.spawn(flight);
        assert.equal(container.children[0].spriteAsset, sprite);
        if (writeOnly) assert.ok(node.destroyed);
        else assert.equal(container.children[0], node);
        layer.dispose();
    }
});
