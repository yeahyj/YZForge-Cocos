import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Scope } from '@forge/core';
import { recordReplay, verifyReplay, seekReplay } from '@forge/kits/replay';
import { initial, CourierStore, sail, type Voyage } from '../assets/code/lobby/start/CourierStore.ts';
import { CourierViewModel } from '../assets/code/lobby/start/CourierViewModel.ts';

test('every leg is reachable and every prefix survives serialization, seeking and undo', () => {
    const queue = [{ state: initial, path: [] as number[] }];
    const seen = new Set<string>();
    let win: { state: Voyage; path: number[] } | undefined;
    for (const row of queue) {
        const { state, path } = row;
        if (state.delivered) {
            win = row;
            break;
        }
        const key = [state.cell, state.leg, state.turns, state.cargo].join('/');
        if (seen.has(key)) continue;
        seen.add(key);
        for (let cell = 0; cell < 9; cell++) {
            const next = sail(state, cell);
            if (next !== state) queue.push({ state: next, path: [...path, cell] });
        }
    }
    assert.ok(win);
    assert.equal(win.path.length, 24);
    const steps = win.path.map((action, i) => ({ atMs: i * 20, action }));
    const tape = JSON.parse(JSON.stringify(recordReplay({ atMs: 0, seed: 0, state: initial }, steps, sail, 5)));
    assert.deepEqual(verifyReplay(tape, sail).state, win.state);
    const owner = new Scope();
    const store = new CourierStore(owner);
    const vm = new CourierViewModel(store);
    vm.tap(8);
    assert.equal(store.canUndo(), false);
    win.path.forEach((index, i) => {
        vm.tap(index);
        assert.deepEqual(store.state(), seekReplay(tape, i + 1, sail).state);
    });
    assert.equal(vm.title(), '全线送达');
    for (let i = win.path.length - 1; i >= 0; i--) {
        vm.tap(store.state().cell);
        assert.deepEqual(store.state(), seekReplay(tape, i, sail).state);
    }
    store.redo();
    assert.equal(store.state().total, 1);
    vm.restart();
    assert.equal(store.canUndo(), false);
    owner.dispose();
    vm.tap(1);
    assert.deepEqual(store.state(), initial);
});
test('fuel, shoals and tidal closures do not consume extra commands', () => {
    const low = { ...initial, cell: 1, turns: 2 };
    assert.equal(sail(low, 4), low);
    const dry = { ...initial, turns: 10 };
    assert.equal(sail(dry, 1), dry);
    const reef = { ...initial, leg: 2, cell: 0 };
    assert.equal(sail(reef, 3), reef);
});
