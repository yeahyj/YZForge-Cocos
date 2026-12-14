import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordReplay, seekReplay, verifyReplay, type Replay, type ReplayReducer } from '@forge/kits/replay';

const start = { atMs: 0, seed: 42 };
const inputs = [1, 2, 3].map((atMs) => ({ atMs, action: atMs }));

test('replay uses JSON value identity for every step independently of snapshot frequency', () => {
    const cell = { x: 1 };
    const state = { left: cell, right: cell, equal: true };
    const reduce: ReplayReducer<typeof state, number> = (previous, action) => {
        assert.ok(Object.isFrozen(previous.left));
        const shared = { x: action };
        return { left: shared, right: shared, equal: previous.left === previous.right };
    };
    const baseline = recordReplay({ ...start, state }, inputs, reduce, 2);
    assert.equal(baseline.format, 'forge-replay-v2');
    assert.notEqual(baseline.snapshots[1].state.left, baseline.snapshots[1].state.right);
    for (const interval of [1, 2, 8]) {
        const tape = recordReplay({ ...start, state }, inputs, reduce, interval);
        assert.deepEqual(tape.checksums, baseline.checksums);
        const restored: Replay<typeof state, number> = JSON.parse(JSON.stringify(tape));
        const final = verifyReplay(restored, reduce);
        assert.equal(final.state.equal, false);
        assert.deepEqual(seekReplay(tape, 3, reduce), final);
        assert.deepEqual(seekReplay(restored, 3, reduce), final);
        assert.notEqual(final.state.left, final.state.right);
    }
    assert.equal(Object.isFrozen(cell), false);
});

test('key order in nested actions and checkpoints cannot change full or resumed playback', () => {
    const fields = { b: 2, a: 1 };
    const state = { fields, total: 0 };
    const steps = inputs.map(({ atMs }) => ({ atMs, action: { fields } }));
    const reduce: ReplayReducer<typeof state, { fields: typeof fields }> = (previous, action) => {
        assert.ok(Object.isFrozen(action.fields));
        return {
            fields: { b: 2, a: 1 },
            total: previous.total + Object.values(previous.fields)[0] + Object.values(action.fields)[0],
        };
    };
    const tape = recordReplay({ ...start, state }, steps, reduce, 2);
    const restored = JSON.parse(JSON.stringify(tape));
    restored.steps[2] = { atMs: 3, action: { fields: { b: 2, a: 1 } } };
    restored.snapshots[1].state.fields = { b: 2, a: 1 };
    const result = verifyReplay(restored, reduce);
    assert.equal(result.state.total, 6);
    assert.deepEqual(seekReplay(restored, 3, reduce), result);
    assert.deepEqual(seekReplay(restored, 2, reduce), tape.snapshots[1]);
    assert.deepEqual(Object.keys(seekReplay(restored, 2, reduce).state.fields), ['a', 'b']);
    assert.deepEqual(Object.keys(restored.snapshots[1].state.fields), ['b', 'a']);
    assert.equal(Object.isFrozen(restored.steps[2].action), false);
});

test('replay rejects lossy data, cycles, missing fields and previous formats', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let getters = 0;
    const accessor = {
        get x() {
            return ++getters;
        },
    };
    for (const value of [cyclic, accessor, new Map(), new Array(2), { x: undefined }, { [Symbol()]: true }]) {
        assert.throws(() => recordReplay({ ...start, state: value }, inputs, () => value), {
            code: 'FORGE_REPLAY_DATA',
        });
    }
    assert.equal(getters, 0);
    const reduce = () => null;
    const tape = recordReplay({ ...start, state: null }, inputs, reduce, 2);
    const restored = JSON.parse(JSON.stringify(tape));
    delete restored.snapshots[1].state;
    assert.throws(() => verifyReplay(restored, reduce), { code: 'FORGE_REPLAY_FORMAT' });
    assert.throws(() => seekReplay(restored, 2, reduce), { code: 'FORGE_REPLAY_FORMAT' });
    const missing = JSON.parse(JSON.stringify(tape));
    delete missing.steps[0].action;
    assert.throws(() => verifyReplay(missing, reduce), { code: 'FORGE_REPLAY_FORMAT' });
    assert.throws(() => verifyReplay({ ...restored, format: 'forge-replay-v1' }, reduce), {
        code: 'FORGE_REPLAY_FORMAT',
    });
});

test('seek only reads the selected checkpoint, its final action and the remaining steps', () => {
    const sum = (state: number, action: number) => state + action;
    const tape = recordReplay({ ...start, state: 0 }, inputs, sum, 2);
    const restored = JSON.parse(JSON.stringify(tape));
    const fail = () => {
        throw Error('unused history');
    };
    Object.defineProperty(restored.snapshots, 0, { get: fail });
    Object.defineProperty(restored.steps, 0, { get: fail });
    assert.equal(seekReplay(restored, 3, sum).state, 6);
});
