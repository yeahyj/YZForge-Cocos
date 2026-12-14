import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Scope, TransactionalPersistStore } from '@forge/core';
import { CommandStore } from '@forge/kits/command';
import { FaultStorage } from './helpers/fault-storage.ts';
import {
    recordReplayAsync,
    verifyReplayAsync,
    recordReplay,
    seekReplay,
    verifyReplay,
    type Replay,
    type ReplayReducer,
} from '@forge/kits/replay';

const start = { atMs: 0, seed: 42 };
const inputs = [1, 2, 3].map((atMs) => ({ atMs, action: atMs }));

test('CommandStore publishes a consistent cursor, preserves redo after failure and ignores late work', () => {
    const owner = new Scope('game');
    const store = new CommandStore<number, number>(owner, 0, (value, delta) => {
        if (delta < 0) throw Error('invalid move');
        return value + delta;
    });
    const seen: unknown[] = [];
    store.state.subscribe(() => seen.push([store.state.peek(), store.canUndo.peek(), store.canRedo.peek()]), owner);
    store.group([1, 2]);
    store.undo();
    assert.throws(() => store.group([2, -1]), /invalid move/);
    assert.equal(store.state.peek(), 0);
    store.redo();
    store.reset(5);
    store.execute(1);
    owner.dispose();
    store.execute(7);
    store.undo();
    assert.equal(store.state.peek(), 6);
    assert.equal(store.canUndo.peek(), false);
    assert.deepEqual(seen, [
        [3, true, false],
        [0, false, true],
        [3, true, false],
        [5, false, false],
        [6, true, false],
    ]);
});

test('CommandStore rolls back history when writing the transaction journal fails', (t) => {
    const owner = new Scope('game');
    t.after(() => owner.dispose());
    const disk = new FaultStorage();
    const db = owner.own(TransactionalPersistStore.open(disk, 'game:'));
    const score = {
        id: 'score',
        version: 1,
        defaultValue: () => 0,
        validate: (n: unknown): n is number => Number.isSafeInteger(n),
    };
    const store = new CommandStore<number, number>(owner, 0, (n, delta) => n + delta, 2);
    const seen: number[] = [];
    store.state.subscribe(() => seen.push(store.state.peek()), owner);
    const step = (delta: number) =>
        db.transaction(() => {
            store.execute(delta);
            db.set(score, store.state.peek());
        });
    step(10);
    disk.arm((call, phase) => (call.op === 'set' && phase === 'before' ? 'fail' : undefined));
    assert.throws(() => step(50), { code: 'FORGE_STORAGE_WRITE_FAILED' });
    disk.arm();
    assert.equal(store.state.peek(), 10);
    assert.equal(db.get(score), 10);
    step(1);
    assert.equal(db.get(score), 11);
    assert.deepEqual(seen, [10, 11]);
    store.undo();
    assert.equal(store.state.peek(), 10);
    store.undo();
    assert.equal(store.state.peek(), 0);
});

test('command drafts preserve the redo branch on abort and publish nested operations together', (t) => {
    const owner = new Scope('game');
    t.after(() => owner.dispose());
    const db = owner.own(TransactionalPersistStore.open(new FaultStorage(), 'moves:'));
    const store = new CommandStore<number, number>(owner, 0, (n, delta) => n + delta, 2);
    store.execute(1);
    store.execute(2);
    store.undo();
    const read = () => [store.state.peek(), store.canUndo.peek(), store.canRedo.peek()];
    const seen: unknown[] = [];
    store.state.subscribe(() => seen.push(read()), owner);
    assert.throws(
        () =>
            db.transaction(() => {
                store.redo();
                store.group([3, 4]);
                store.undo();
                assert.deepEqual(read(), [3, true, true]);
                store.reset(100);
                assert.deepEqual(read(), [100, false, false]);
                throw Error('abort');
            }),
        /abort/,
    );
    assert.deepEqual(read(), [1, true, true]);
    db.transaction(() => {
        store.redo();
        assert.equal(store.state.peek(), 3);
        db.transaction(() => store.group([4, 5]));
        assert.deepEqual(read(), [12, true, false]);
        assert.deepEqual(seen, []);
    });
    assert.deepEqual(seen, [[12, true, false]]);
    store.undo();
    assert.deepEqual(read(), [3, true, true]);
});

test('rolling back a transaction cannot reactivate history controls after scope disposal', (t) => {
    const root = new Scope('game');
    t.after(() => root.dispose());
    const db = root.own(TransactionalPersistStore.open(new FaultStorage(), 'exit:'));
    const owner = root.child('round');
    const store = new CommandStore<number, number>(owner, 0, (n, delta) => n + delta);
    store.execute(1);
    store.execute(2);
    store.undo();
    assert.throws(
        () =>
            db.transaction(() => {
                store.execute(10);
                owner.dispose();
                throw Error('abort');
            }),
        /abort/,
    );
    assert.equal(store.state.peek(), 1);
    assert.equal(store.canUndo.peek(), false);
    assert.equal(store.canRedo.peek(), false);
});

test('CommandStore ignores commands as soon as subtree disposal starts', () => {
    const owner = new Scope('game');
    const executed: number[] = [];
    const store = new CommandStore<number, number>(owner, 0, (state, delta) => {
        executed.push(delta);
        return state + delta;
    });
    const seen: number[] = [];
    store.state.subscribe(() => seen.push(store.state.peek()), owner);
    store.execute(1);
    owner.child('round').onDispose(() => {
        store.execute(5);
        store.undo();
        store.redo();
    });
    owner.onDispose(() => {
        store.group([6, 7]);
        store.reset(42);
    });
    owner.dispose();
    assert.deepEqual(executed, [1]);
    assert.deepEqual(seen, [1]);
    assert.equal(store.state.peek(), 1);
    assert.equal(store.canUndo.peek(), false);
    assert.equal(store.canRedo.peek(), false);
});

test('CommandStore discards a result when its reducer closes the owner', () => {
    const owner = new Scope('game');
    const store = new CommandStore<number, number>(owner, 1, (state, delta) => {
        owner.dispose();
        return state + delta;
    });
    store.execute(9);
    assert.equal(store.state.peek(), 1);
    assert.equal(store.canUndo.peek(), false);
});

test('replay uses JSON value identity for every step independently of snapshot frequency', () => {
    const cell = { x: 1 };
    const state = { left: cell, right: cell, equal: true };
    const reduce: ReplayReducer<typeof state, number> = (previous, action) => {
        assert.ok(Object.isFrozen(previous.left));
        const shared = { x: action };
        return { left: shared, right: shared, equal: previous.left === previous.right };
    };
    const baseline = recordReplay({ ...start, state }, inputs, reduce, 2);
    assert.equal(baseline.format, 'forge-replay-v3');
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

test('resuming a replay isolates frozen input from state before and after a JSON round trip', async () => {
    const initial = { ...start, state: { cards: [{ id: 7 }] } };
    const previous = verifyReplay(
        recordReplay(initial, [], (s) => s),
        (s) => s,
    );
    const card = previous.state.cards[0];
    const moves = inputs.map(({ atMs }) => ({ atMs, action: card }));
    const move: ReplayReducer<typeof initial.state, typeof card> = (s, action) => ({
        cards: s.cards.filter((entry) => entry !== action),
    });
    const sync = recordReplay(previous, moves, move, 2);
    const chunked = await recordReplayAsync(previous, moves, move, { interval: 2, batchSize: 1 });
    assert.deepEqual(sync, chunked);
    for (const tape of [sync, chunked]) {
        assert.notEqual(tape.snapshots[0].state.cards[0], card);
        assert.notEqual(tape.snapshots[0].state.cards[0], tape.steps[0].action);
        assert.notEqual(tape.steps[0].action, tape.steps[1].action);
        assert.equal(tape.snapshots[0].state.cards[0], tape.snapshots[1].state.cards[0]);
        const restored: typeof tape = JSON.parse(JSON.stringify(tape));
        const final = verifyReplay(tape, move);
        assert.deepEqual(final.state, initial.state);
        assert.deepEqual(verifyReplay(restored, move), final);
        assert.deepEqual(await verifyReplayAsync(restored, move, { batchSize: 2 }), final);
        for (let count = 0; count <= moves.length; count++)
            assert.deepEqual(seekReplay(restored, count, move), seekReplay(tape, count, move));
    }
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

test('incremental hashing handles repeated immutable leaves, shared references and snapshot restoration', () => {
    const row = { id: 1 };
    const initial = { ...start, state: [row, row] };
    const reduce = (s: readonly { id: number }[], n: number) => (n === 1 ? [s[1], s[1]] : [s[0], { id: n }]);
    const tape = recordReplay(initial, inputs, reduce, 1);
    assert.notEqual(tape.snapshots[1].state[0], tape.snapshots[1].state[1]);
    assert.equal(tape.snapshots[2].state[0], tape.snapshots[1].state[0]);
    const restored = JSON.parse(JSON.stringify(tape));
    assert.deepEqual(verifyReplay(restored, reduce), seekReplay(restored, 3, reduce));
    restored.snapshots[2].state[1].id++;
    assert.throws(() => verifyReplay(restored, reduce), { code: 'FORGE_REPLAY_DIVERGED' });
});

test('verification detects a frozen checkpoint from another recording at the first mismatched step', async () => {
    const sum = (s: number, n: number) => s + n;
    const tape = recordReplay({ ...start, state: 0 }, inputs, sum, 1);
    const other = recordReplay({ ...start, state: 10 }, inputs, sum, 1);
    const snapshots = [...tape.snapshots];
    snapshots[2] = other.snapshots[2];
    const swapped = { ...tape, snapshots };
    const failure = {
        code: 'FORGE_REPLAY_DIVERGED',
        details: { index: 1, atMs: 2, expected: tape.checksums[2], actual: other.checksums[2] },
    };
    assert.throws(() => verifyReplay(swapped, sum), failure);
    assert.throws(() => seekReplay(swapped, 2, sum), failure);
    await assert.rejects(verifyReplayAsync(swapped, sum, { batchSize: 1 }), failure);
});

test('chunked recording and verification agree across different yield and checkpoint boundaries', async () => {
    const initial = { ...start, state: 0 };
    const reduce: ReplayReducer<number, number> = (s, n, f) => s + f.random.int(7) + f.deltaMs + f.index + n;
    const expected = recordReplay(initial, inputs, reduce, 2);
    const marks: number[] = [];
    const tape = await recordReplayAsync(initial, inputs, reduce, {
        interval: 2,
        batchSize: 1,
        yieldFrame: async (i) => {
            marks.push(i);
        },
    });
    assert.deepEqual(tape, expected);
    assert.deepEqual(marks, [1, 2]);
    assert.deepEqual(await verifyReplayAsync(tape, reduce, { batchSize: 2 }), verifyReplay(expected, reduce));
    const owner = new Scope('replay');
    await assert.rejects(
        verifyReplayAsync(tape, reduce, {
            owner,
            batchSize: 1,
            yieldFrame: async () => {
                owner.dispose();
            },
        }),
        { code: 'FORGE_SCOPE_DISPOSED' },
    );
    await assert.rejects(verifyReplayAsync(tape, reduce, { batchSize: 0 }), { code: 'FORGE_REPLAY_BATCH' });
    const bad = JSON.parse(JSON.stringify(tape));
    bad.steps[2].action = 12;
    await assert.rejects(
        verifyReplayAsync(bad, reduce, { batchSize: 2 }),
        (e: any) => e.code === 'FORGE_REPLAY_DIVERGED' && e.details.index === 2,
    );
});

for (const mode of ['record', 'verify']) {
    test(mode + ' cancels a pending scoped frame and allows guardAsync to settle', async () => {
        const owner = new Scope('replay');
        const initial = { ...start, state: 0 };
        const sum = (state: number, n: number) => state + n;
        const tape = recordReplay(initial, inputs, sum);
        let frame: (() => void) | undefined;
        const schedule = {
            owner,
            batchSize: 1,
            yieldFrame: () =>
                new Promise<void>((resolve) => {
                    owner.listen<void>((tick) => {
                        frame = tick;
                        return () => {
                            frame = undefined;
                        };
                    }, resolve);
                }),
        };
        const pending =
            mode === 'record'
                ? recordReplayAsync(initial, inputs, sum, schedule)
                : verifyReplayAsync(tape, sum, schedule);
        const tracked = owner.guardAsync<unknown>(pending);
        assert.ok(frame);
        owner.dispose();
        assert.equal(frame, undefined);
        await assert.rejects(Promise.race([tracked, setImmediate('still pending')]), { code: 'FORGE_SCOPE_DISPOSED' });
        assert.equal(owner.inspect().inFlightCount, 0);
        await owner.whenSettled();
    });
}

test('replay unregisters the frame cancellation callback on success and on scheduler failure', async () => {
    const owner = new Scope('replay');
    const sum = (state: number, n: number) => state + n;
    const tape = recordReplay({ ...start, state: 0 }, inputs, sum);
    const schedule = { owner, batchSize: 1 };
    await verifyReplayAsync(tape, sum, { ...schedule, yieldFrame: async () => {} });
    assert.equal(owner.inspect().cleanupCount, 0);
    await assert.rejects(
        verifyReplayAsync(tape, sum, {
            ...schedule,
            yieldFrame: () => {
                throw Error('broken frame');
            },
        }),
        /broken frame/,
    );
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
});
