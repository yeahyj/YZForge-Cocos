import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LightsStore } from '../assets/code/lobby/start/LightsStore.ts';
import { LightsViewModel } from '../assets/code/lobby/start/LightsViewModel.ts';
test('corner affects three cells, never wraps across rows, and can be undone', () => {
    const store = new LightsStore();
    const before = store.state().board;
    store.press(2);
    assert.equal(store.state().board ^ before, 0b100110);
    store.press(2);
    assert.equal(store.state().board, before);
});
test('three moves solve the puzzle and lock it until restart', () => {
    const vm = new LightsViewModel(new LightsStore());
    for (const i of [0, 4, 7, 3]) vm.press(i);
    assert.equal(vm.status(), '全部点亮！共 3 步');
    for (let i = 0; i < 9; i++) assert.ok(vm.lit(i));
    vm.reset();
    assert.equal(vm.status(), '步数  0');
});
