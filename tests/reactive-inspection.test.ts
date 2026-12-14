import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Scope, computed, signal, effect, enableReactiveInspection, inspectReactivity } from '@forge/core';

it('observes only live edges without retaining values, projecting cold signals or disturbing the host graph', () => {
    const panel = new Scope();
    const other = new Scope();
    const page = new Scope();
    const a = signal('private-player-name'),
        b = signal('another-secret'),
        left = signal(true);
    let runs = 0;
    const title = computed(() => {
        runs++;
        return left() ? a() : b();
    });
    assert.deepEqual(inspectReactivity().edges, []);
    enableReactiveInspection(panel);
    enableReactiveInspection(other);
    title.peek();
    assert.equal(inspectReactivity().computed, 0);
    effect(() => {
        title();
        a();
    }, page);
    const off = title.subscribe(() => {}, page);
    const first = inspectReactivity();
    assert.deepEqual([first.effects, first.computed, first.subscriptions, first.edges.length], [1, 1, 1, 5]);
    assert.equal(JSON.stringify(first).includes('private-player-name'), false);
    assert.equal(runs, 1);
    panel.dispose();
    left.set(false);
    assert.equal(runs, 2);
    const second = inspectReactivity();
    assert.equal(second.edges.length, 5);
    assert.notDeepEqual(
        first.edges.filter((e) => e.kind === 'computed'),
        second.edges.filter((e) => e.kind === 'computed'),
    );
    off();
    assert.equal(inspectReactivity().subscriptions, 0);
    page.dispose();
    assert.equal(inspectReactivity().edges.length, 0);
    other.dispose();
    const handle = effect(() => {
        title();
    });
    assert.equal(inspectReactivity().edges.length, 0);
    handle.dispose();
});

it('bounds debug samples and drops all metadata when the last observer closes', () => {
    const panel = new Scope(),
        owner = new Scope();
    enableReactiveInspection(panel);
    const list = Array.from({ length: 4200 }, () => signal(1));
    effect(() => {
        for (const read of list) read();
    }, owner);
    assert.equal(inspectReactivity().truncated, true);
    assert.equal(inspectReactivity().edges.length, 4096);
    panel.dispose();
    assert.throws(() => enableReactiveInspection(panel), { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(inspectReactivity().truncated, false);
    assert.equal(inspectReactivity().edges.length, 0);
    owner.dispose();
});
