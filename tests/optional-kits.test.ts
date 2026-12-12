import assert from 'node:assert/strict';
import { it } from 'node:test';
import { computed, ForgeError, signal, TransactionalPersistStore } from '@forge/core';
import { Attribute } from '@forge/kits/attributes';
import { evaluateCondition, type Condition } from '@forge/kits/conditions';
import { firstShortfall, planExchange } from '@forge/kits/economy';
import { Inventory, type ItemAmount } from '@forge/kits/inventory';
import { planOffline } from '@forge/kits/offline';
import { Quest, type QuestState } from '@forge/kits/quests';
import { SeededRandom, WeightedTable } from '@forge/kits/random';
import { replayTrace, type TraceFrame, type TraceSnapshot, type TraceStep } from '@forge/kits/simulation';

it('reports only the unmet branches of nested requirements, including negative and empty groups', () => {
    const condition: Condition<number> = {
        all: [
            { any: [{ rule: 0 }, { rule: 1 }] },
            { not: { any: [{ rule: 2 }, { rule: 3 }] } },
            { not: { all: [] } },
            { any: [] },
        ],
    };
    const failures = [
        { path: [1, 'not', 0], expected: false, reason: 'rule', rule: 2 },
        { path: [1, 'not', 1], expected: false, reason: 'rule', rule: 3 },
        { path: [2, 'not'], expected: false, reason: 'empty-group' },
        { path: [3], expected: true, reason: 'empty-group' },
    ];
    assert.deepEqual(evaluateCondition(condition, Boolean, 'all'), { passed: false, failures });
    assert.deepEqual(evaluateCondition(condition, Boolean), { passed: false, failures: failures.slice(0, 1) });
    const alternative = { any: [condition, { not: { all: [{ rule: 1 }, { rule: 0 }] } }] };
    assert.deepEqual(evaluateCondition(alternative, Boolean), { passed: true, failures: [] });
    assert.deepEqual(evaluateCondition({ all: [] }, Boolean), { passed: true, failures: [] });
});

it('short-circuits signal reads, then tracks new rules once a previously sufficient option fails', () => {
    const available = [signal(true), signal(false)];
    const seen: number[] = [];
    const result = computed(() =>
        evaluateCondition({ any: [{ rule: 0 }, { rule: 1 }] }, (id) => {
            seen.push(id);
            return available[id]();
        }),
    );
    assert.equal(result().passed, true);
    available[1].set(true);
    assert.equal(result().passed, true);
    assert.deepEqual(seen, [0]);
    available[0].set(false);
    assert.equal(result().passed, true);
    available[1].set(false);
    assert.deepEqual(result().failures, [{ path: [0], expected: true, reason: 'rule', rule: 0 }]);
    assert.deepEqual(seen, [0, 0, 1, 0, 1]);
});

it('aggregates each currency once and prohibits using same-exchange rewards as payment', () => {
    const pair = (currency: number, amount: number) => ({ currency, amount });
    const costs = [pair(0, 0), pair(2, 3), pair(1, 1), pair(2, 1)];
    const gains = [pair(1, 1), pair(2, 8), pair(3, 1), pair(3, 2)];
    const seen: number[] = [];
    const wallet = [0, 1, 3, 2];
    const read = (currency: number) => {
        seen.push(currency);
        return wallet[currency];
    };
    assert.deepEqual(firstShortfall(read, costs), { currency: 2, shortfall: 1 });
    assert.deepEqual(planExchange(read, costs, gains), { ok: false, currency: 2, shortfall: 1 });
    assert.deepEqual(seen, [2, 2]);
    wallet[2] = 4;
    assert.deepEqual(planExchange(read, costs, gains), {
        ok: true,
        changes: [
            { currency: 2, before: 4, after: 8 },
            { currency: 3, before: 2, after: 5 },
        ],
    });
    assert.deepEqual(seen, [2, 2, 2, 1, 3]);
    assert.deepEqual(wallet, [0, 1, 4, 2]);
    assert.equal(firstShortfall(read, costs), undefined);
    assert.throws(() => planExchange(read, [pair(1, -1)], []), /FORGE_EXCHANGE_AMOUNT/);
    assert.throws(() => planExchange(read, [], [pair(1, Number.MAX_SAFE_INTEGER)]), /FORGE_EXCHANGE_OVERFLOW/);
    assert.throws(() => firstShortfall(() => NaN, costs), /FORGE_EXCHANGE_BALANCE/);
});

it('packs items into partial stacks after consuming materials and validates persisted snapshots', () => {
    const bag = new Inventory<number>(3, (id) => (id === 1 ? 10 : 1));
    const known = (item: unknown): item is number => item === 1 || item === 2;
    const contents = [
        { item: 1, amount: 12 },
        { item: 2, amount: 1 },
    ];
    assert.equal(bag.validate(contents, known), true);
    for (const invalid of [
        null,
        [null],
        [contents[1], contents[1]],
        [{ item: 1, amount: 31 }],
        [{ item: 2, amount: 0 }],
        [{ item: 3, amount: 1 }],
    ]) {
        assert.equal(bag.validate(invalid, known), false);
    }
    assert.deepEqual(bag.plan(contents, { add: [{ item: 1, amount: 9 }] }), {
        ok: false,
        reason: 'full',
        item: 1,
        shortfall: 1,
    });
    const next = bag.plan(contents, {
        take: [contents[1]],
        add: [
            { item: 1, amount: 5 },
            { item: 1, amount: 13 },
        ],
    });
    assert.deepEqual(next, { ok: true, usedSlots: 3, contents: [{ item: 1, amount: 30 }] });
    assert.deepEqual(contents, [
        { item: 1, amount: 12 },
        { item: 2, amount: 1 },
    ]);
    const large = new Inventory<string>(Number.MAX_SAFE_INTEGER, () => 1);
    const items = [{ item: 'a', amount: Number.MAX_SAFE_INTEGER }];
    assert.deepEqual(large.plan([], { add: items }), { ok: true, contents: items, usedSlots: Number.MAX_SAFE_INTEGER });
    assert.throws(() => large.plan(items, { add: items }), /FORGE_INVENTORY_OVERFLOW/);
});

it('transfers an entire batch or neither side, even with different stack limits and repeated items', () => {
    const left = new Inventory<string>(2, () => 10);
    const right = new Inventory<string>(2, () => 3);
    const source = [
        { item: 'a', amount: 10 },
        { item: 'b', amount: 3 },
    ];
    assert.throws(() => left.transferTo(source, left, source, source), /FORGE_INVENTORY_SAME_CONTAINER/);
    const destination = [{ item: 'b', amount: 2 }];
    const transfer = (n: number) =>
        left.transferTo(source, right, destination, [
            { item: 'a', amount: 2 },
            { item: 'b', amount: 1 },
            { item: 'a', amount: n },
        ]);
    assert.deepEqual(transfer(9), { ok: false, reason: 'shortfall', item: 'a', shortfall: 1 });
    assert.deepEqual(transfer(2), { ok: false, reason: 'full', item: 'a', shortfall: 1 });
    assert.deepEqual(transfer(1), {
        ok: true,
        source: [
            { item: 'a', amount: 7 },
            { item: 'b', amount: 2 },
        ],
        destination: [
            { item: 'b', amount: 3 },
            { item: 'a', amount: 3 },
        ],
    });
    assert.deepEqual(source, [
        { item: 'a', amount: 10 },
        { item: 'b', amount: 3 },
    ]);
    assert.deepEqual(destination, [{ item: 'b', amount: 2 }]);
});

it('matches an independent slot calculation across mixed take and add requests', () => {
    const random = new SeededRandom(88);
    const limits = [1, 3, 5];
    const bag = new Inventory<number>(8, (id) => limits[id]);
    let amounts = [2, 4, 6];
    let snapshot: readonly ItemAmount<number>[] = amounts.map((amount, item) => ({ item, amount }));
    for (let i = 0; i < 1000; ++i) {
        const next = amounts.slice();
        function request(direction: number) {
            return Array.from({ length: random.int(4) }, () => {
                const item = random.int(3);
                const amount = random.int(5) + 1;
                next[item] += amount * direction;
                return { item, amount };
            });
        }
        const take = request(-1);
        const covered = next.every((n) => n >= 0);
        const add = request(1);
        const slots = next.reduce((total, n, id) => total + Math.ceil(n / limits[id]), 0);
        const result = bag.plan(snapshot, { take, add });
        assert.equal(result.ok, covered && slots <= 8);
        if (!result.ok) continue;
        assert.equal(result.usedSlots, slots);
        const actual = [0, 0, 0];
        for (const row of result.contents) actual[row.item] = row.amount;
        assert.deepEqual(actual, next);
        snapshot = result.contents;
        amounts = next;
    }
});

it('replays the same random stream after a checkpoint and preserves source arrays', () => {
    const random = new SeededRandom(0);
    assert.deepEqual(
        Array.from({ length: 4 }, () => random.nextUint32()),
        [2462723854, 1020716019, 454327756, 1275600319],
    );
    const resumed = new SeededRandom(random.state);
    const input = Object.freeze([1, 2, 3, 4, 5]);
    assert.deepEqual(resumed.shuffle(input), random.shuffle(input));
    assert.equal(random.nextFloat(), resumed.nextFloat());
    assert.equal(random.int(2 ** 32), resumed.nextUint32());
    assert.throws(() => new SeededRandom(-1), /FORGE_RANDOM_SEED/);
    assert.throws(() => random.int(0), /FORGE_RANDOM_RANGE/);
});

it('rejects out-of-range random samples and maps each positive weight to its exact interval', (t) => {
    const random = new SeededRandom(1);
    const words = [0xffff_ffff, 0, 1, 2];
    t.mock.method(random, 'nextUint32', () => words.shift()!);
    const table = new WeightedTable([
        { weight: 1, value: 'x' },
        { weight: 0, value: 'disabled' },
        { weight: 2, value: 'y' },
    ]);
    assert.equal(table.totalWeight, 3);
    assert.deepEqual([table.draw(random), table.draw(random), table.draw(random)], ['x', 'y', 'y']);
    assert.deepEqual(words, []);
    for (const weight of [0, -1, 0.5, 2 ** 32 + 1]) {
        assert.throws(() => new WeightedTable([{ weight, value: 1 }]), /FORGE_RANDOM_WEIGHT/);
    }
});

it('caps elapsed offline time, retains only fractional progress and never rewinds paid time', () => {
    const policy = { intervalMs: 100, capMs: 250 };
    const first = planOffline({ throughMs: 25, carryMs: 20 }, 600, policy);
    assert.deepEqual(first, { periods: 2, creditedMs: 250, skippedMs: 325, next: { throughMs: 600, carryMs: 70 } });
    for (const now of [500, 600]) {
        assert.deepEqual(planOffline(first.next, now, policy), {
            periods: 0,
            creditedMs: 0,
            skippedMs: 0,
            next: first.next,
        });
    }
    const second = planOffline(first.next, 630, policy);
    assert.deepEqual(second, { periods: 1, creditedMs: 30, skippedMs: 0, next: { throughMs: 630, carryMs: 0 } });
    assert.throws(() => planOffline({ throughMs: 0, carryMs: 100 }, 1, policy), /FORGE_OFFLINE_TIME/);
    assert.throws(() => planOffline(first.next, 0, { ...policy, intervalMs: 0 }), /FORGE_OFFLINE_POLICY/);
});

it('replaces modifiers by source, caches the breakdown, clamps once and detects overflow', () => {
    const attr = new Attribute(8, { min: 5, max: 20 });
    attr.set('a', { flat: 2, rate: 0.25 });
    attr.set('b', { factor: 2, rate: 0.25 });
    const old = attr.inspect();
    assert.deepEqual(old, { base: 8, flat: 2, rate: 0.5, factor: 2, raw: 30, value: 20 });
    attr.set('a', { flat: 2, rate: 0.25 });
    assert.equal(attr.inspect(), old);
    attr.set('b', { flat: 2 });
    assert.equal(attr.value, 15);
    assert.equal(attr.remove('a'), true);
    assert.equal(attr.remove('a'), false);
    assert.equal(attr.value, 10);
    attr.base = -1;
    assert.equal(attr.value, 5);
    assert.throws(() => attr.set('b', { rate: Infinity }), /FORGE_ATTRIBUTE_MODIFIER/);
    assert.equal(attr.value, 5);
    attr.set('b', { flat: 8, factor: Number.MAX_VALUE });
    assert.throws(() => attr.value, /FORGE_ATTRIBUTE_OVERFLOW/);
});

it('advances multiple objectives per event, survives row reordering and refuses invalid saves', () => {
    const goals = [
        { id: 'total', event: 1, target: 6 },
        { id: '__proto__', event: 1, target: 5, mode: 'best' as const },
    ];
    const quest = new Quest<number>(goals);
    const start = quest.initial();
    assert.equal(quest.advance(start, 0), start);
    const half = quest.advance(start, 1, 3);
    const progress = quest.advance(half, 1, 3);
    assert.equal(quest.status(progress), 'active');
    assert.equal(progress.counts.total, 6);
    assert.equal(progress.counts.__proto__, 3);
    assert.equal(quest.claim(progress), undefined);
    assert.equal(quest.validate({ ...progress, claimed: true }), false);
    assert.equal(quest.validate({ counts: { total: 1 }, claimed: false }), false);
    const resumed = new Quest(goals.reverse());
    assert.equal(resumed.validate(JSON.parse(JSON.stringify(progress))), true);
    const ready = resumed.advance(progress, 1, Number.MAX_SAFE_INTEGER);
    assert.equal(resumed.status(ready), 'ready');
    const claimed = resumed.claim(ready)!;
    assert.equal(resumed.status(claimed), 'claimed');
    assert.equal(resumed.claim(claimed), undefined);
    assert.equal(resumed.advance(claimed, 1), claimed);
    assert.throws(() => new Quest([goals[0], goals[0]]), /FORGE_QUEST_GOAL/);
});

it('rolls back a failed grant and persists a quest reward exactly once across restarts', () => {
    const disk = new Map<string, string>();
    const quest = new Quest([{ id: 1, event: 'finish', target: 1 }]);
    const bag = new Inventory<string>(1, () => 2);
    type State = { progress: QuestState; bag: readonly ItemAmount<string>[]; balance: number };
    function open() {
        const journal = TransactionalPersistStore.open(
            {
                getItem: (key) => disk.get(key) ?? null,
                setItem: (key, value) => {
                    disk.set(key, value);
                },
                removeItem: (key) => {
                    disk.delete(key);
                },
            },
            'kits:',
        );
        const ledger = journal.openLedger<State>({
            ledgerId: 'profile',
            initialState: () => ({ progress: quest.advance(quest.initial(), 'finish'), bag: [], balance: 0 }),
            validateState: (value): value is State => {
                const state = value as Partial<State> | null;
                return (
                    !!state &&
                    quest.validate(state.progress) &&
                    Number.isSafeInteger(state.balance) &&
                    bag.validate(state.bag, (key): key is string => typeof key === 'string')
                );
            },
        });
        const claim = (amount: number) =>
            journal.commitReceipt(ledger, {
                orderId: 'quest-42-1',
                channel: 'quest',
                productId: '42',
                payload: { amount },
                applyState(state) {
                    const progress = quest.claim(state.progress);
                    if (!progress) throw new Error('not ready');
                    const plan = bag.plan(state.bag, { add: [{ item: 'a', amount }] });
                    if (!plan.ok) throw new Error(plan.reason);
                    const exchange = planExchange(() => state.balance, [], [{ currency: 'b', amount: 3 }]);
                    assert.ok(exchange.ok);
                    return { progress, bag: plan.contents, balance: exchange.changes[0].after };
                },
            });
        return { journal, ledger, claim };
    }
    const first = open();
    assert.throws(() => first.claim(3), /full/);
    assert.equal(first.ledger.lastSeq, 0);
    assert.equal(first.ledger.getState().progress.claimed, false);
    assert.equal(first.claim(2).status, 'committed');
    first.journal.dispose();
    const next = open();
    assert.equal(next.claim(2).status, 'duplicate');
    assert.equal(next.ledger.lastSeq, 1);
    assert.deepEqual(next.ledger.getState(), {
        progress: { counts: { 1: 1 }, claimed: true },
        bag: [{ item: 'a', amount: 2 }],
        balance: 3,
    });
    next.journal.dispose();
});

it('replays typed inputs with absolute times, stable ties and resumable state including the random stream', () => {
    type Action = { kind: 'roll' } | { kind: 'scale'; factor: number };
    const trace: TraceStep<Action>[] = [
        { atMs: 110, action: { kind: 'roll' } },
        { atMs: 110, action: { kind: 'scale', factor: 2 } },
        { atMs: 125, action: { kind: 'roll' } },
    ];
    const initial = { atMs: 100, state: 1, seed: 0 };
    function reduce(state: number, action: Action, { deltaMs, random }: TraceFrame) {
        const next = state + deltaMs;
        return action.kind === 'scale' ? next * action.factor : next + random.int(10);
    }
    const snapshots: TraceSnapshot<number>[] = [];
    const end = replayTrace(initial, trace, reduce, (snapshot, index, action) => {
        assert.equal(snapshot.state, [15, 30, 54][index]);
        assert.equal(snapshot.atMs, trace[index].atMs);
        assert.equal(action, trace[index].action);
        snapshots.push(snapshot);
    });
    assert.deepEqual(replayTrace(initial, [], reduce), initial);
    assert.deepEqual(replayTrace(initial, trace, reduce), end);
    assert.deepEqual(replayTrace(snapshots[0], trace.slice(1), reduce), end);
    assert.deepEqual(end, snapshots[2]);
});

it('keeps the failing action and original cause when a thrown value cannot be formatted', () => {
    const cause = Object.create(null);
    assert.throws(
        () =>
            replayTrace({ atMs: 0, seed: 7, state: 0 }, [{ atMs: 4, action: 'move' }], () => {
                throw cause;
            }),
        (error) => {
            assert.ok(error instanceof ForgeError);
            assert.equal(error.code, 'FORGE_TRACE_STEP');
            assert.deepEqual(error.details, { phase: 'reduce', seed: 7, action: 'move', atMs: 4, index: 0, cause });
            assert.equal(error.details?.cause, cause);
            return true;
        },
    );
});

it('rejects descending timestamps before playback and identifies the exact failing action and phase', () => {
    const start = { atMs: 0, state: 0, seed: 7 };
    const trace = [
        { atMs: 3, action: 'a' },
        { atMs: 8, action: 'b' },
    ];
    let calls = 0;
    const reduce = (n: number) => {
        calls++;
        return n + 1;
    };
    assert.throws(() => replayTrace(start, trace.slice().reverse(), reduce), { code: 'FORGE_TRACE_TIME' });
    assert.equal(calls, 0);
    assert.throws(() => replayTrace(start, trace, reduce, async () => {}), { code: 'FORGE_ASYNC_FORBIDDEN' });
    const failed = new Error('wrong result');
    const fail = (value: number) => {
        if (value === 2) throw failed;
    };
    for (const phase of ['reduce', 'assertStep']) {
        assert.throws(
            () =>
                replayTrace(
                    start,
                    trace,
                    (n) => {
                        if (phase === 'reduce') fail(n + 1);
                        return n + 1;
                    },
                    ({ state }) => fail(state),
                ),
            (error) => {
                assert.ok(error instanceof ForgeError);
                assert.equal(error.code, 'FORGE_TRACE_STEP');
                assert.deepEqual(error.details, { phase, seed: 7, action: 'b', atMs: 8, index: 1, cause: failed });
                return true;
            },
        );
    }
});
