import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ForgeError, Scope } from '@forge/core';
import { CommandHistory } from '@forge/kits/command';
import { parallel, race, runFlow, sequence, type FlowStep } from '@forge/kits/flow';
import { InputRouter, type InputAction } from '@forge/kits/input';
import { recordReplay, seekReplay, verifyReplay, type Replay } from '@forge/kits/replay';
import { replayTrace, type TraceFrame } from '@forge/kits/simulation';
import { StateMachine } from '@forge/kits/state-machine';

function gate<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

it('composes typed steps in order and disposes the parallel branches before advancing', async () => {
    const root = new Scope();
    const events: string[] = [];
    const ready = gate();
    const run = runFlow(
        root,
        sequence(
            (scope) => {
                events.push('begin');
                scope.onDispose(() => void events.push('end'));
                return 3;
            },
            parallel(
                async (scope) => {
                    scope.onDispose(() => void events.push('left closed'));
                    await ready.promise;
                    return 'left';
                },
                (scope) => {
                    scope.onDispose(() => void events.push('right closed'));
                    ready.resolve();
                    return 42;
                },
            ),
            () => {
                events.push('done');
                return true;
            },
        ),
    );
    const outcome = await run.result;
    assert.equal(outcome.status, 'completed');
    const values: [number, [string, number], boolean] = outcome.value;
    assert.deepEqual(values, [3, ['left', 42], true]);
    assert.deepEqual(events, ['begin', 'right closed', 'left closed', 'done', 'end']);
    run.cancel();
    assert.equal(root.inspect().children.length, 0);
    root.dispose();
});

it('stops an unopened flow, suppresses late commits and tracks cancelled work through the owner', async () => {
    for (const cancelOwner of [true, false]) {
        const root = new Scope();
        let ran = 0;
        const unopened = runFlow(root, () => ran++);
        unopened.cancel();
        assert.deepEqual(await unopened.result, { status: 'cancelled' });
        const waiting = gate(),
            started = gate();
        const run = runFlow(
            root,
            sequence(
                async (scope) => {
                    started.resolve();
                    await waiting.promise;
                    scope.commit(() => ran++);
                },
                () => ran++,
            ),
        );
        await started.promise;
        if (cancelOwner) root.dispose();
        else run.cancel();
        assert.deepEqual(await run.result, { status: 'cancelled' });
        assert.ok(root.inFlightCount > 0);
        waiting.resolve();
        await root.whenSettled();
        assert.equal(root.inFlightCount, 0);
        assert.equal(ran, 0);
        root.dispose();
    }
});

it('cancels the other branches on first success or failure and absorbs their late rejections', async () => {
    for (const mode of ['race', 'parallel'] as const) {
        const root = new Scope();
        const loser = gate();
        let cleaned = 0;
        const pending: FlowStep = (scope) => {
            scope.onDispose(() => {
                cleaned++;
            });
            return loser.promise;
        };
        const fail = () => {
            throw Error('failed');
        };
        const winner = race(pending, () => 'winner');
        const run = mode === 'race' ? runFlow(root, winner) : runFlow(root, parallel(pending, fail));
        if (mode === 'race') assert.deepEqual(await run.result, { status: 'completed', value: 'winner' });
        else await assert.rejects(run.result, /failed/);
        assert.equal(cleaned, 1);
        assert.equal(root.inspect().children.length, 0);
        assert.ok(root.inFlightCount > 0);
        loser.reject(Error('late'));
        await root.whenSettled();
        root.dispose();
    }
});

it('retains work and cleanup exceptions for standalone tasks, branches and state entry', async () => {
    const owner = new Scope();
    const work = Error('work'),
        cleanup = Error('cleanup');
    const fail: FlowStep = (scope) => {
        scope.onDispose(() => {
            throw cleanup;
        });
        throw work;
    };
    const machine = new StateMachine(owner, { broken: { enter: ({ scope }) => fail(scope) } });
    const containsCleanup = (e: unknown): boolean =>
        e === cleanup ||
        (e instanceof ForgeError && Array.isArray(e.details?.failures) && e.details.failures.some(containsCleanup));
    for (const task of [runFlow(owner, fail).result, runFlow(owner, parallel(fail)).result, machine.go('broken')]) {
        await assert.rejects(
            task,
            (e: ForgeError) =>
                e.code === 'FORGE_FLOW_CLEANUP_FAILED' &&
                e.details?.cause === work &&
                containsCleanup(e.details.cleanup),
        );
    }
    owner.dispose();
});

it('waits for each exit, preserves the common ancestor and prevents concurrent state transitions', async () => {
    const root = new Scope();
    const events: string[] = [];
    const started = gate(),
        finish = gate();
    const machine = new StateMachine<'play' | 'run' | 'pause'>(root, {
        play: {
            enter: ({ scope }) => {
                events.push('play');
                scope.onDispose(() => void events.push('release play'));
            },
            exit: () => {
                events.push('leave play');
            },
        },
        run: {
            parent: 'play',
            enter: ({ scope }) => {
                events.push('run');
                scope.onDispose(() => void events.push('release run'));
            },
            exit: async ({ from, to, scope }) => {
                events.push(from + ' to ' + to);
                started.resolve();
                await finish.promise;
                assert.ok(!scope.disposed);
            },
        },
        pause: {
            parent: 'play',
            enter: () => {
                events.push('pause');
            },
            exit: () => {
                events.push('leave pause');
            },
        },
    });
    assert.equal(await machine.go('run'), 'completed');
    await machine.go('run');
    const switching = machine.go('pause');
    await started.promise;
    assert.equal(machine.busy, true);
    assert.ok(machine.is('play'));
    assert.equal(machine.current, 'run');
    await assert.rejects(machine.go(null), { code: 'FORGE_STATE_BUSY' });
    finish.resolve();
    assert.equal(await switching, 'completed');
    assert.equal(machine.current, 'pause');
    await machine.go(null);
    assert.equal(machine.current, null);
    assert.deepEqual(events, [
        'play',
        'run',
        'run to pause',
        'release run',
        'pause',
        'leave pause',
        'leave play',
        'release play',
    ]);
    machine.dispose();
    assert.equal(root.inspect().children.length, 0);
    await assert.rejects(machine.go('play'), { code: 'FORGE_SCOPE_DISPOSED' });
    root.dispose();
});

it('keeps the current state when cancelling exit and prevents a late hook from changing a subsequent transition', async () => {
    const root = new Scope();
    const started = gate(),
        finish = gate();
    let blocked = true,
        exits = 0,
        released = 0;
    const machine = new StateMachine(root, {
        idle: {
            enter: ({ scope }) => {
                scope.onDispose(() => {
                    released++;
                });
            },
            exit: async ({ transition }) => {
                if (blocked) {
                    started.resolve();
                    await finish.promise;
                }
                transition.commit(() => exits++);
            },
        },
        ready: {},
    });
    await machine.go('idle');
    const change = machine.go('ready');
    await started.promise;
    machine.cancel();
    assert.equal(await change, 'cancelled');
    assert.equal(machine.current, 'idle');
    assert.equal(released, 0);
    blocked = false;
    await machine.go('ready');
    finish.resolve();
    await root.whenSettled();
    assert.equal(machine.current, 'ready');
    assert.equal(exits, 1);
    assert.equal(released, 1);
    root.dispose();
    assert.equal(machine.current, null);
});

it('rolls back an interrupted entry, can retry a failed exit and releases scopes exactly once', async () => {
    const root = new Scope();
    const wait = gate(),
        started = gate();
    let releases = 0;
    let mode: 'wait' | 'fail' | 'ok' = 'wait';
    let rejectExit = true;
    const machine = new StateMachine<'root' | 'leaf'>(root, {
        root: {},
        leaf: {
            parent: 'root',
            enter: async ({ scope }) => {
                scope.onDispose(() => {
                    releases++;
                });
                if (mode === 'wait') {
                    started.resolve();
                    await wait.promise;
                }
                if (mode === 'fail') throw Error('bad entry');
            },
            exit: async () => {
                if (rejectExit) throw Error('bad exit');
            },
        },
    });
    const change = machine.go('leaf');
    await started.promise;
    machine.cancel();
    assert.equal(await change, 'cancelled');
    assert.equal(machine.current, 'root');
    assert.equal(releases, 1);
    mode = 'fail';
    await assert.rejects(machine.go('leaf'), /bad entry/);
    assert.equal(machine.current, 'root');
    assert.equal(releases, 2);
    mode = 'ok';
    await machine.go('leaf');
    await assert.rejects(machine.go(null), /bad exit/);
    assert.equal(machine.current, 'leaf');
    rejectExit = false;
    await machine.go(null);
    wait.resolve();
    await root.whenSettled();
    assert.equal(machine.current, null);
    assert.equal(releases, 3);
    root.dispose();
});

it('rejects missing parents and cycles before allocating a scope', () => {
    const owner = new Scope();
    assert.throws(() => new StateMachine(owner, { a: { parent: 'b' }, b: { parent: 'a' } }), {
        code: 'FORGE_STATE_CYCLE',
    });
    assert.throws(() => new StateMachine(owner, { a: { parent: 'bad' as 'a' } }), { code: 'FORGE_STATE_UNKNOWN' });
    assert.equal(owner.inspect().children.length, 0);
    owner.dispose();
});

it('distinguishes cancellation after activation from teardown during an unfinished entry', async () => {
    const owner = new Scope();
    const started = gate();
    const wait = gate();
    const machine = new StateMachine(owner, {
        idle: {},
        loading: {
            enter: async () => {
                started.resolve();
                await wait.promise;
            },
        },
    });
    const active = machine.go('idle');
    await Promise.resolve();
    machine.cancel();
    assert.equal(await active, 'completed');
    assert.equal(machine.current, 'idle');
    const loading = machine.go('loading');
    await started.promise;
    owner.dispose();
    assert.equal(await loading, 'cancelled');
    wait.resolve();
    await owner.whenSettled();
    assert.equal(machine.current, null);
});

it('bounds history and preserves redo on no-ops or failed groups without rerunning commands', () => {
    let calls = 0;
    const history = new CommandHistory<number, number>(
        0,
        (state, delta) => {
            calls++;
            if (delta === 99) throw Error('bad command');
            return state + delta;
        },
        2,
    );
    history.execute(1);
    history.group([2, 3]);
    history.execute(4);
    assert.equal(history.undo(), 6);
    assert.equal(history.undo(), 1);
    assert.equal(history.canUndo, false);
    assert.equal(history.redo(), 6);
    assert.equal(calls, 4);
    assert.throws(() => history.group([1, 99]), /bad command/);
    assert.equal(history.execute(0), 6);
    assert.ok(history.canRedo);
    assert.equal(history.redo(), 10);
    history.undo();
    assert.equal(history.execute(7), 13);
    assert.equal(history.redo(), 13);
    assert.equal(history.canRedo, false);
    history.reset();
    assert.equal(history.state, 13);
    assert.equal(history.canUndo, false);
    history.reset(2);
    assert.equal(history.undo(), 2);
    const optional = new CommandHistory<number | undefined, number>(undefined, (_, n) => n);
    optional.execute(7);
    optional.reset(undefined);
    assert.equal(optional.state, undefined);
});

it('rejects asynchronous and reentrant command execution before changing the history', () => {
    assert.throws(() => new CommandHistory(0, () => 1, 0), { code: 'FORGE_COMMAND_LIMIT' });
    const history = new CommandHistory<number, number>(0, (value, delta) => {
        if (delta === 1) history.undo();
        if (delta === 2) return Promise.resolve(1) as unknown as number;
        return value + delta;
    });
    assert.throws(() => history.execute(1), { code: 'FORGE_COMMAND_BUSY' });
    assert.throws(() => history.execute(2), { code: 'FORGE_ASYNC_FORBIDDEN' });
    assert.equal(history.state, 0);
    assert.equal(history.execute(3), 3);
});

const start = { atMs: 100, seed: 14, state: 0 };
const actions = [1, 3, -4, 5, 7, 2, 16].map((action, index) => ({ atMs: 100 + Math.floor(index / 2) * 10, action }));
function reduce(value: number, action: number, { index, random, deltaMs }: TraceFrame) {
    return value + action + random.int(50) + index + deltaMs;
}

it('seeks from the closest snapshot with the original index, time and random stream', () => {
    const record = recordReplay(start, actions, reduce, 3);
    const tape: Replay<number, number> = JSON.parse(JSON.stringify(record));
    assert.equal(tape.snapshots.length, 3);
    assert.deepEqual(verifyReplay(tape, reduce), replayTrace(start, actions, reduce));
    for (let count = 0; count <= actions.length; count++) {
        const visited: number[] = [];
        const result = seekReplay(tape, count, (state, action, frame) => {
            visited.push(frame.index);
            return reduce(state, action, frame);
        });
        assert.deepEqual(result, replayTrace(start, actions.slice(0, count), reduce));
        assert.equal(visited.length, count % 3);
    }
});

it('reports the first divergent result, random cursor, input or stored checkpoint', () => {
    const tape = recordReplay(start, actions, reduce, 3);
    const diverged = (index: number) => (e: unknown) =>
        e instanceof ForgeError && e.code === 'FORGE_REPLAY_DIVERGED' && e.details?.index === index;
    assert.throws(() => verifyReplay(tape, (s, a, f) => reduce(s, a, f) + (f.index === 2 ? 1 : 0)), diverged(2));
    assert.throws(
        () =>
            verifyReplay(tape, (s, a, f) => {
                const result = reduce(s, a, f);
                if (f.index === 4) f.random.nextUint32();
                return result;
            }),
        diverged(4),
    );
    const changed = actions.map((action) => ({ ...action }));
    changed[1].action++;
    assert.throws(
        () => verifyReplay({ ...tape, steps: changed }, (s, _a, f) => reduce(s, actions[f.index].action, f)),
        diverged(1),
    );
    const altered = tape.snapshots.map((snapshot) => ({ ...snapshot }));
    altered[1].state++;
    assert.throws(() => verifyReplay({ ...tape, snapshots: altered }, reduce), diverged(2));
    assert.throws(() => seekReplay({ ...tape, snapshots: altered }, 4, reduce), diverged(2));
});

it('reports absolute step failures after seeking and prevents negative zero snapshot drift', () => {
    const tape = recordReplay(start, actions, reduce, 2);
    const fail = () => {
        throw Error('failed');
    };
    const atTwo = (e: ForgeError) => e.details?.index === 2 && e.message.includes('step 2');
    assert.throws(() => seekReplay(tape, 3, fail), atTwo);
    const reordered = actions.map((row, i) => (i === 2 ? { ...row, atMs: 1 } : row));
    assert.throws(() => seekReplay({ ...tape, steps: reordered }, 3, reduce), atTwo);
    const negative = (_: number, _a: number, f: TraceFrame) => (f.index === 1 ? -0 : 0);
    assert.throws(() => recordReplay(start, actions, negative, 2), { code: 'FORGE_REPLAY_DATA' });
    const input = recordReplay(start, [{ atMs: 100, action: -0 }], reduce);
    assert.equal(input.steps[0].action, 0);
});

it('uses a detached recording and rejects invalid time, range, data and snapshot metadata', () => {
    const initial = { atMs: 0, state: { gold: 2 }, seed: 0 };
    const steps = [{ atMs: 1, action: { amount: 3 } }];
    const grant = (state: { gold: number }, action: { amount: number }) => ({ gold: state.gold + action.amount });
    const tape = recordReplay(initial, steps, grant);
    assert.deepEqual(verifyReplay({ ...tape, steps: [{ action: { amount: 3 }, atMs: 1 }] }, grant).state, { gold: 5 });
    steps[0].action.amount = 8;
    initial.state.gold = 9;
    assert.deepEqual(verifyReplay(tape, grant).state, { gold: 5 });
    assert.throws(() => verifyReplay({ ...tape, checksums: [] }, grant), { code: 'FORGE_REPLAY_FORMAT' });
    assert.throws(() => seekReplay(tape, 2, grant), { code: 'FORGE_REPLAY_RANGE' });
    assert.throws(() => recordReplay(initial, steps, grant, 0), { code: 'FORGE_REPLAY_INTERVAL' });
    assert.throws(() => recordReplay(initial, [{ atMs: -1, action: { amount: 2 } }], grant), {
        code: 'FORGE_TRACE_TIME',
    });
    assert.throws(() => recordReplay(initial, [{ atMs: 1, action: { amount: NaN } }], grant), {
        code: 'FORGE_REPLAY_DATA',
    });
    assert.deepEqual(verifyReplay(recordReplay(start, [], reduce), reduce), start);
});

it('accepts a typed InputRouter recording without a host or a second event format', () => {
    const owner = new Scope();
    let now = 0;
    const router = new InputRouter<'vote'>(owner, { 'key:32': 'vote' }, { nowMs: () => now });
    const recording = router.record(owner);
    router.button('key:32', true);
    now = 40;
    router.button('key:32', false);
    owner.dispose();
    const vote = (count: number, action: InputAction<'vote'>) => count + action.value;
    const tape = recordReplay({ atMs: 0, seed: 0, state: 0 }, recording.steps, vote);
    assert.equal(verifyReplay(tape, vote).state, 1);
    assert.equal(seekReplay(tape, 2, vote).atMs, 40);
});
