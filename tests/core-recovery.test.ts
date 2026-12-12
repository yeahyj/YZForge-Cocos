import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ScopeContract } from '@forge/contracts';
import { CalendarClock, Scope, SystemClockDriver, TransactionalPersistStore, dayKey } from '@forge/core';
import { NativeOrderedEventBridge } from '@forge/runtime';
import type { BannerHandle } from '@forge/runtime/channels';

// Exercised by tsc only. Type erasure to ScopeContract must not bypass synchronous ownership.
export function checkScopeOwnership(owner: ScopeContract, banner: BannerHandle) {
    // @ts-expect-error A non-async method can still return a Promise.
    owner.own({ dispose: () => Promise.resolve() });
    // @ts-expect-error BannerHandle.dispose may return a Promise and is already owned by its mount scope.
    owner.own(banner);
    // @ts-expect-error The concrete scope must enforce the same rule.
    new Scope().own(banner);
    const owned = owner.own({ id: 42, dispose() {} });
    return owned.id;
}

it('retries a rolled back day change and publishes only the final committed boundary', () => {
    const owner = new Scope();
    const start = Date.UTC(2026, 11, 12);
    let now = start;
    const driver = new SystemClockDriver(
        false,
        () => 0,
        () => now,
    );
    driver.wake = () => () => {};
    const calendar = owner.own(new CalendarClock(driver));
    const tx = owner.own(
        TransactionalPersistStore.open({ getItem: () => null, setItem() {}, removeItem() {} }, 'calendar:'),
    );
    const seen: string[] = [];
    calendar.onDayChange((key) => seen.push(key), owner);
    now += 86_400_000;
    assert.throws(
        () =>
            tx.transaction(() => {
                assert.equal(calendar.refreshBoundary(), dayKey(now));
                throw Error('rollback');
            }),
        /rollback/,
    );
    assert.equal(calendar.dayKey(), dayKey(start));
    assert.deepEqual(seen, []);
    driver.setBackground(true);
    driver.setBackground(false);
    assert.equal(calendar.dayKey(), dayKey(now));
    assert.equal(calendar.refreshBoundary(), dayKey(now));
    assert.deepEqual(seen, [dayKey(now)]);
    tx.transaction(() => {
        calendar.syncAnchor({ serverUtcMs: now + 86_400_000, rttMs: 0 });
        calendar.syncAnchor({ serverUtcMs: now, rttMs: 0 });
        assert.equal(calendar.dayKey(), dayKey(now));
    });
    assert.deepEqual(seen, [dayKey(now)]);
    tx.transaction(() => {
        calendar.syncAnchor({ serverUtcMs: now + 86_400_000, rttMs: 0 });
        calendar.refreshBoundary();
        assert.equal(seen.length, 1);
    });
    assert.deepEqual(seen, [dayKey(now), dayKey(now + 86_400_000)]);
    owner.dispose();
});

function anchoredCalendar() {
    const owner = new Scope();
    const start = Date.UTC(2026, 11, 12);
    const driver = new SystemClockDriver(
        false,
        () => 0,
        () => start,
    );
    const wakes = new Map<() => void, number>();
    driver.wake = (run, delay) => {
        wakes.set(run, delay);
        return () => wakes.delete(run);
    };
    const calendar = owner.own(new CalendarClock(driver));
    const tx = owner.own(
        TransactionalPersistStore.open({ getItem: () => null, setItem() {}, removeItem() {} }, 'anchors:'),
    );
    const seen: number[] = [];
    calendar.onDayChange((_key, at) => seen.push(at), owner);
    return { owner, calendar, tx, seen, wakes, start };
}

it('keeps a server correction on rollback and schedules a prompt day refresh outside the transaction', () => {
    const { owner, calendar, tx, seen, wakes, start } = anchoredCalendar();
    const corrected = Date.UTC(2026, 11, 13);
    assert.throws(
        () =>
            tx.transaction(() => {
                calendar.syncAnchor({ serverUtcMs: corrected, rttMs: 0 });
                throw Error('rollback');
            }),
        /rollback/,
    );
    assert.equal(calendar.nowMs(), corrected);
    assert.equal(calendar.dayKey(), dayKey(start));
    assert.deepEqual(seen, []);
    assert.deepEqual([...wakes.values()], [1]);
    for (const run of [...wakes.keys()]) run();
    assert.equal(calendar.dayKey(), dayKey(corrected));
    assert.deepEqual(seen, [corrected]);
    assert.deepEqual([...wakes.values()], [86_400_000]);
    owner.dispose();
    assert.equal(wakes.size, 0);
});

it('notifies using the final observation when the same date is staged more than once', () => {
    const { owner, calendar, tx, seen, start } = anchoredCalendar();
    const first = Date.UTC(2026, 11, 13, 1);
    const final = Date.UTC(2026, 11, 13, 2);
    tx.transaction(() => {
        for (const serverUtcMs of [first, start, final]) calendar.syncAnchor({ serverUtcMs, rttMs: 0 });
        assert.deepEqual(seen, []);
    });
    assert.deepEqual(seen, [final]);
    owner.dispose();
});

it('reports each failed native listener and still delivers typed and wildcard events', (t) => {
    const failedReports = t.mock.method(console, 'error', () => {});
    const owner = new Scope();
    const errors: string[] = [];
    const seen: string[] = [];
    let flush!: () => void;
    const bridge = owner.own(
        new NativeOrderedEventBridge({
            clock: new SystemClockDriver(),
            scheduleNextSafeFrame(run) {
                flush = run;
                return () => {};
            },
            onError(error, event) {
                errors.push(String(error) + '/' + event.bridgeSeq);
                if (errors.length === 1) throw Error('reporter offline');
            },
        }),
    );
    for (const type of ['reward', '*']) {
        bridge.on(
            type,
            () => {
                throw Error(type + ' a');
            },
            owner,
        );
        bridge.on(
            type,
            () => {
                throw Error(type + ' b');
            },
            owner,
        );
        bridge.on(type, () => seen.push(type), owner);
    }
    bridge.postFromNative({ type: 'reward', payload: 1 });
    flush();
    assert.deepEqual(errors, ['Error: reward a/1', 'Error: reward b/1', 'Error: * a/1', 'Error: * b/1']);
    assert.equal(failedReports.mock.callCount(), 1);
    assert.match(String(failedReports.mock.calls[0].arguments[1]), /reporter offline/);
    assert.deepEqual(seen, ['reward', '*']);
    owner.dispose();
});
