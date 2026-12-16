import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineRedDotKey } from '@forge/contracts';
import {
    CalendarClock,
    FixedStepClock,
    RedDotEngine,
    Scope,
    SecondTicker,
    SystemClockDriver,
    TransactionalPersistStore,
    batch,
    computed,
    createStopwatch,
    effect,
    signal,
} from '@forge/core';
import { DiscreteEventClock, WaypointGraph, gridRoute } from '@forge/kits/simulation';
import { memory } from './helpers/ledger-memory';

it('finishes publishing a committed draft after a comparator fails and starts deferred effects', (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const disk = new Map<string, string>();
    const tx = TransactionalPersistStore.open(
        {
            getItem: (key) => disk.get(key) ?? null,
            setItem: (key, value) => disk.set(key, value),
            removeItem: (key) => disk.delete(key),
        },
        'signals:',
    );
    const owner = new Scope();
    const broken = signal(0, {
        equals(a, b) {
            if (a === 0 && b === 2) throw Error('bad comparison');
            return a === b;
        },
    });
    const other = signal<number | undefined>(0);
    let calls = 0;
    tx.transaction(() => {
        broken.set(1);
        broken.set(2);
        other.set(5);
        other.set(undefined);
        assert.equal(other.peek(), undefined);
        effect(() => {
            calls++;
            assert.equal(other(), undefined);
        }, owner);
    });
    assert.equal(other(), undefined);
    assert.equal(calls, 1);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[1]), /bad comparison/);
    owner.dispose();
    tx.dispose();
});

it('tracks late cleanup through a detached child and reports failures even after immediate rejection', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const root = new Scope();
    const child = root.child('load');
    const released: number[] = [];
    const pending = child.guardAsync(Promise.resolve(1), (value) => released.push(value));
    child.dispose();
    assert.equal(root.inFlightCount, 1);
    await assert.rejects(pending, { code: 'FORGE_SCOPE_DISPOSED' });
    await root.whenSettled();
    assert.equal(root.inFlightCount, 0);
    const late = child.guardAsync(Promise.resolve(2), (value) => {
        released.push(value);
        throw Error('late cleanup');
    });
    await assert.rejects(late, { code: 'FORGE_SCOPE_DISPOSED' });
    await child.whenSettled();
    assert.equal(errors.mock.callCount(), 1);
    assert.deepEqual(released, [1, 2]);
    root.dispose();
});

it('queries each visited grid cell at most once and keeps east-first tie breaking', () => {
    const queried = new Set<number>();
    const route = gridRoute(3, 3, 0, 8, (i) => {
        assert.ok(!queried.has(i));
        queried.add(i);
        return i !== 4;
    });
    assert.deepEqual(route, [0, 1, 2, 5, 8]);
    assert.deepEqual(
        gridRoute(1, 1, 0, 0, () => true),
        [0],
    );
    assert.equal(
        gridRoute(1, 3, 0, 2, (i) => i !== 1),
        undefined,
    );
});

it('reorders, deduplicates and drops wide dependencies without retaining stale branches', () => {
    const inputs = Array.from({ length: 100 }, (_, i) => signal(i));
    const indices = inputs.map((_, i) => i);
    const order = signal(indices);
    const total = computed(() => order().reduce((sum, i) => sum + inputs[i](), 0));
    let calls = 0;
    const sub = effect(() => {
        calls++;
        assert.equal(
            total(),
            order.peek().reduce((sum, i) => sum + inputs[i].peek(), 0),
        );
    });
    order.set([...indices].reverse());
    assert.equal(calls, 1);
    inputs[99].set(101);
    order.set([4, 2, 4]);
    assert.equal(calls, 3);
    batch(() => {
        inputs[0].set(-1);
        inputs[99].set(0);
    });
    assert.equal(calls, 3);
    inputs[4].set(8);
    order.set(indices);
    inputs[99].set(99);
    assert.equal(calls, 6);
    sub.dispose();
    inputs[4].set(3);
    assert.equal(calls, 6);
    assert.equal(total(), 4948);
});

it('does not restart effects disposed by their own cleanup and runs late cleanups once', () => {
    const owner = new Scope();
    const value = signal(0);
    const events: string[] = [];
    effect(() => {
        events.push('run:' + value());
        return () => owner.dispose();
    }, owner);
    value.set(1);
    assert.deepEqual(events, ['run:0']);
    const nested = new Scope();
    effect((cleanup) => {
        cleanup(() => events.push('before'));
        nested.dispose();
        cleanup(() => events.push('after'));
        return () => {
            events.push('returned');
        };
    }, nested);
    assert.deepEqual(events, ['run:0', 'before', 'after', 'returned']);
});

it('does not subscribe the outer effect to signals read by a nested cleanup', () => {
    const cleanupState = signal(1);
    const inner = effect(() => () => {
        cleanupState();
    });
    let outerCalls = 0;
    const outer = effect(() => {
        outerCalls++;
        inner.dispose();
    });
    cleanupState.set(2);
    assert.equal(outerCalls, 1);
    outer.dispose();
});

it('detaches immediately if a synchronous subscription closes its owner before returning', () => {
    const owner = new Scope();
    let offCalls = 0;
    const detach = owner.listen(
        (send) => {
            send();
            return () => {
                offCalls++;
            };
        },
        () => owner.dispose(),
    );
    detach();
    assert.equal(offCalls, 1);
});

it('rejects asynchronous disposables before owning them', () => {
    const owner = new Scope();
    // @ts-expect-error Scope.own only accepts synchronous dispose methods.
    assert.throws(() => owner.own({ async dispose() {} }), { code: 'FORGE_ASYNC_FORBIDDEN' });
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
});

it('releases a late resource once before rejecting ownership on a closed scope', () => {
    const owner = new Scope();
    owner.dispose();
    const resource = {
        releases: 0,
        dispose() {
            this.releases++;
        },
    };
    assert.throws(() => owner.own(resource), { code: 'FORGE_SCOPE_DISPOSED' });
    assert.equal(resource.releases, 1);
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
    assert.equal(resource.releases, 1);
});

it('releases externally owned red dot sources and publishes zero on engine teardown', () => {
    const engine = new RedDotEngine();
    const owner = new Scope();
    const input = signal(3);
    const key = defineRedDotKey('reward');
    const group = defineRedDotKey('inbox');
    const output = engine.signalOf(group);
    engine.bindSignal(key, input, owner);
    engine.defineGroup(group, [key, key], 'sum', owner);
    const seen: number[] = [];
    effect(() => {
        seen.push(output());
    }, owner);
    engine.dispose();
    input.set(7);
    assert.equal(owner.inspect().cleanupCount, 1);
    assert.deepEqual(seen, [3, 0]);
    assert.equal(output(), 0);
    assert.throws(() => engine.signalOf(key), { code: 'FORGE_REDDOT_DISPOSED' });
    assert.equal(engine.inspect().slotCount, 0);
    owner.dispose();
});

it('tracks red dot registrations across commit, rollback and irreversible scope disposal', () => {
    const tx = TransactionalPersistStore.open(memory().disk, 'dots:');
    const engine = new RedDotEngine();
    const key = defineRedDotKey('mail');
    const owner = new Scope(),
        next = new Scope();
    const source = signal(7);
    const seen: number[] = [];
    engine.bindSignal(key, signal(5), owner);
    const output = engine.signalOf(key);
    const sub = effect(() => void seen.push(output()));
    tx.transaction(() => {
        owner.dispose();
        engine.bindSignal(key, source, next);
        assert.equal(output(), 7);
    });
    source.set(8);
    assert.deepEqual(seen, [5, 7, 8]);
    const replacement = new Scope();
    assert.throws(
        () =>
            tx.transaction(() => {
                next.dispose();
                engine.defineLeaf(key, 9, replacement);
                assert.equal(output(), 9);
                throw Error('abort');
            }),
        /abort/,
    );
    assert.equal(replacement.inspect().cleanupCount, 0);
    assert.equal(engine.inspect().activeCount, 0);
    assert.equal(output(), 0);
    engine.defineLeaf(key, 2, replacement);
    assert.throws(
        () =>
            tx.transaction(() => {
                engine.setCount(key, 3);
                throw Error('abort');
            }),
        /abort/,
    );
    source.set(10);
    assert.deepEqual(seen, [5, 7, 8, 0, 2]);
    sub.dispose();
    replacement.dispose();
    engine.dispose();
    tx.dispose();
});

it('tracks short-circuited red dot groups and detects cycles after releasing a child', () => {
    const engine = new RedDotEngine();
    const a = defineRedDotKey('a');
    const b = defineRedDotKey('b');
    const top = defineRedDotKey('top');
    const first = engine.defineLeaf(a, 1);
    const source = signal(2);
    let reads = 0;
    engine.bindSignal(
        b,
        computed(() => {
            reads++;
            return source();
        }),
    );
    engine.defineGroup(top, [a, b], 'any');
    const seen: number[] = [];
    const output = engine.signalOf(top);
    const sub = effect(() => {
        seen.push(output());
    });
    source.set(3);
    assert.equal(reads, 0);
    first.dispose();
    assert.equal(reads, 1);
    source.set(0);
    assert.deepEqual(seen, [1, 0]);
    assert.throws(() => engine.defineGroup(a, [top]), { code: 'FORGE_REDDOT_CYCLE' });
    engine.defineLeaf(a, 2);
    assert.deepEqual(seen, [1, 0, 1]);
    sub.dispose();
    engine.dispose();
});

function manualClock() {
    let wall = Date.UTC(2026, 10, 1, 23, 59, 59);
    const wakes = new Set<() => void>();
    const driver = new SystemClockDriver(
        false,
        () => wall,
        () => wall,
    );
    driver.wake = (callback) => {
        wakes.add(callback);
        return () => wakes.delete(callback);
    };
    return {
        driver,
        wakes,
        tick() {
            wall += 1000;
            for (const wake of Array.from(wakes)) wake();
        },
    };
}

it('rearms a shared ticker after an observer throws, skips detached entries, and unlinks scopes', () => {
    const { driver, wakes, tick } = manualClock();
    const owner = new Scope();
    const ticker = new SecondTicker(driver);
    let calls = 0;
    const removeFirst = ticker.subscribe(() => {
        removeSecond();
        throw Error('bad tick');
    }, owner);
    const removeSecond = ticker.subscribe(() => assert.fail('detached callback'), owner);
    ticker.subscribe(() => {
        calls++;
    }, owner);
    assert.throws(tick, /bad tick/);
    assert.equal(calls, 1);
    assert.equal(wakes.size, 1);
    removeFirst();
    tick();
    assert.equal(calls, 2);
    ticker.dispose();
    assert.equal(wakes.size, 0);
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
});

it('does not leave orphaned subscriptions when initial ticker publication closes its scope', () => {
    const { driver, wakes, tick } = manualClock();
    const ticker = new SecondTicker(driver);
    const owner = new Scope();
    const off = ticker.second.subscribe(() => owner.dispose());
    tick();
    ticker.subscribe(() => {}, owner);
    assert.equal(ticker.subscriberCount, 0);
    assert.equal(wakes.size, 0);
    off();
    const replacement = new Scope();
    ticker.subscribe(() => {}, replacement);
    assert.equal(wakes.size, 1);
    replacement.dispose();
    assert.equal(wakes.size, 0);
    ticker.dispose();
});

it('isolates day-change failures and rejects registration after disposal', () => {
    const { driver, tick, wakes } = manualClock();
    const owner = new Scope();
    const calendar = new CalendarClock(driver);
    let calls = 0;
    calendar.onDayChange(() => {
        throw Error('bad day');
    }, owner);
    calendar.onDayChange(() => {
        calls++;
    }, owner);
    assert.throws(tick, /bad day/);
    assert.equal(calls, 1);
    assert.equal(wakes.size, 1);
    calendar.dispose();
    assert.throws(() => calendar.onDayChange(() => {}, owner), { code: 'FORGE_CALENDAR_DISPOSED' });
    assert.equal(wakes.size, 0);
    assert.equal(owner.inspect().cleanupCount, 0);
    owner.dispose();
});

it('notifies other clock listeners even if one fails and rejects disposed stopwatch owners before subscribing', () => {
    const { driver } = manualClock();
    let calls = 0;
    const off = driver.onStateChange(() => {
        throw Error('clock');
    });
    const detach = driver.onStateChange(() => {
        calls++;
    });
    assert.throws(() => driver.setBackground(true), /clock/);
    assert.equal(calls, 1);
    off();
    detach();
    const owner = new Scope();
    owner.dispose();
    driver.onStateChange = () => assert.fail('registered state listener');
    assert.throws(() => createStopwatch(driver, owner), { code: 'FORGE_SCOPE_DISPOSED' });
});

it('applies a constant-time fixed-step cap, preserves fractions and uses a consistent scale range', () => {
    assert.throws(() => new FixedStepClock({ initialTimeScale: 33 }), { code: 'FORGE_INVALID_TIMESCALE' });
    const clock = new FixedStepClock({ maxCatchUpSteps: 60 });
    assert.equal(clock.step(1000).steps, 60);
    assert.equal(clock.step(1).steps, 0);
    clock.hitstop(50);
    assert.equal(clock.step(40).steps, 0);
    assert.equal(clock.step(26).steps, 1);
    assert.equal(clock.step(100000).steps, 60);
    assert.equal(clock.elapsedSimMs, clock.fixedDeltaMs * clock.tickCount);
    const tiny = new FixedStepClock({ fixedDeltaMs: 1e-10 });
    assert.equal(tiny.step(0.5e-10).steps, 0);
    assert.equal(tiny.step(0.5e-10).steps, 1);
});

it('clears paused and active events while retaining the group pause and time', () => {
    const clock = new DiscreteEventClock<string>();
    const stale = clock.scheduleAt(10, 'stale', 0, 'held');
    clock.setPaused('held', true);
    clock.scheduleAt(3, 'stale');
    clock.clear();
    assert.equal(clock.pending, 0);
    assert.equal(clock.cancel(stale), false);
    clock.scheduleAt(2, 'fresh', 0, 'held');
    clock.step(20, () => assert.fail('paused event fired'));
    clock.setPaused('held', false);
    const events: string[] = [];
    clock.step(30, (event) => !!events.push(event));
    assert.deepEqual(events, ['fresh']);
    assert.equal(clock.pending, 0);
    assert.equal(clock.nowFor('held'), 30);
});

it('removes arbitrary events, preserves tie order and checks resumption overflow atomically', () => {
    const clock = new DiscreteEventClock<number>();
    const expected = [];
    for (let i = 0; i < 500; i++) {
        const at = (i * 37) % 23;
        const priority = (i * 13) % 7;
        const id = clock.scheduleAt(at, i, priority, i % 2 ? 'held' : undefined);
        expected.push({ i, at, priority, id });
    }
    clock.setPaused('held', true);
    for (const entry of expected) if (entry.i % 3) assert.equal(clock.cancel(entry.id), true);
    clock.setPaused('held', false);
    const seen: number[] = [];
    clock.step(30, (event) => !!seen.push(event));
    assert.deepEqual(
        seen,
        expected
            .filter((e) => !(e.i % 3))
            .sort((a, b) => a.at - b.at || a.priority - b.priority || a.i - b.i)
            .map((e) => e.i),
    );
    const late = clock.scheduleAt(Number.MAX_SAFE_INTEGER, 1, 0, 'held');
    clock.setPaused('held', true);
    clock.step(1, () => false);
    assert.throws(() => clock.setPaused('held', false), { code: 'FORGE_SIMULATION_OVERFLOW' });
    assert.equal(clock.nowFor('held'), 30);
    assert.equal(clock.cancel(late), true);
});

it('chooses the shortest waypoint path after reducing distances and preserves equal-cost insertion order', () => {
    const points = [
        { id: 0, x: 0, y: 0, adjacent: [1, 2, 3] },
        { id: 1, x: -1, y: 0, adjacent: [4] },
        { id: 2, x: 2, y: 0, adjacent: [4] },
        { id: 3, x: 2, y: 0, adjacent: [5] },
        { id: 4, x: 3, y: 0, adjacent: [6] },
        { id: 5, x: 3, y: 0, adjacent: [6] },
        { id: 6, x: 4, y: 0, adjacent: [] },
    ];
    const graph = new WaypointGraph(points);
    assert.deepEqual(
        graph.route(0, 6)?.map((p) => p.id),
        [0, 2, 4, 6],
    );
    assert.equal(graph.route(6, 0), undefined);
});
