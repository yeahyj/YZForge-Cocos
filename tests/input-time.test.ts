import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FixedStepClock, Scope } from '@forge/core';
import { InputRouter } from '@forge/kits/input';
import { SeededRandom } from '@forge/kits/random';
import { replayTrace } from '@forge/kits/simulation';

it('retains the fractional tick both at and beyond the catch-up limit', () => {
    const clock = new FixedStepClock({ fixedDeltaMs: 10 });
    assert.deepEqual(clock.step(85), {
        steps: 8,
        droppedSteps: 0,
        fixedDeltaMs: 10,
        alpha: 0.5,
        elapsedSimMs: 80,
        tickCount: 8,
    });
    assert.equal(clock.step(5).tickCount, 9);
    const overloaded = clock.step(95);
    assert.equal(overloaded.steps, 8);
    assert.equal(overloaded.droppedSteps, 1);
    assert.equal(overloaded.alpha, 0.5);
    assert.equal(clock.step(5).droppedSteps, 0);
    assert.equal(clock.tickCount, 18);
    assert.equal(clock.step(100).droppedSteps, 2);
    assert.equal(clock.droppedSteps, 3);
    clock.reset();
    assert.equal(clock.droppedSteps, 0);
    assert.equal(clock.step(0).alpha, 0);
    assert.throws(() => clock.step(Number.MAX_VALUE), /FORGE_INVALID_DELTA/);
    assert.equal(clock.tickCount, 0);
});

it('conserves simulated, skipped and fractional time across arbitrary bursts', () => {
    const clock = new FixedStepClock({ fixedDeltaMs: 7, maxCatchUpSteps: 3 });
    const random = new SeededRandom(42);
    let elapsed = 0;
    for (let i = 0; i < 10000; i++) {
        const delta = random.int(100);
        elapsed += delta;
        const { tickCount, alpha } = clock.step(delta);
        assert.ok(alpha >= 0 && alpha < 1);
        assert.ok(Math.abs(elapsed - (tickCount + clock.droppedSteps + alpha) * 7) < 1e-8);
    }
});

it('uses the same number of random draws per simulated second across rendering rates', () => {
    function simulate(hz: number) {
        const clock = new FixedStepClock();
        const random = new SeededRandom(1337);
        let total = 0;
        for (let frame = 0; frame < hz * 60; frame++) {
            const { steps } = clock.step(1000 / hz);
            for (let i = 0; i < steps; i++) total += random.int(100);
        }
        assert.equal(clock.tickCount, 3600);
        assert.equal(clock.droppedSteps, 0);
        return { total, seed: random.state };
    }
    const expected = simulate(60);
    for (const hz of [24, 30, 59, 90, 120, 144]) assert.deepEqual(simulate(hz), expected);
});

it('keeps independent pauses and rate modifiers alive across a clock reset', () => {
    const scene = new Scope();
    const pause = scene.child('pause');
    const dialog = scene.child('dialog');
    const clock = new FixedStepClock({ fixedDeltaMs: 10, initialTimeScale: 2 });
    const resume = clock.pause(pause);
    clock.pause(dialog);
    const normal = clock.multiplyTimeScale(0.25, dialog);
    clock.multiplyTimeScale(2, scene);
    assert.equal(clock.timeScale, 1);
    clock.setPaused(true);
    clock.reset();
    resume();
    resume();
    pause.dispose();
    assert.equal(clock.paused, true);
    clock.hitstop(10);
    assert.equal(clock.step(100).steps, 0);
    assert.equal(clock.hitstopRemainingMs, 10);
    dialog.dispose();
    normal();
    assert.equal(clock.timeScale, 4);
    assert.equal(clock.step(15).steps, 2);
    clock.setTimeScale(20);
    assert.equal(clock.timeScale, 32);
    const restore = clock.multiplyTimeScale(0, scene);
    assert.equal(clock.step(10).steps, 0);
    restore();
    scene.dispose();
    assert.equal(clock.timeScale, 20);
    assert.throws(() => clock.pause(scene), /FORGE_SCOPE_DISPOSED/);
    assert.equal(clock.paused, false);
});

it('routes starts by priority and only sends updates to the original listeners', () => {
    const scene = new Scope();
    const modal = scene.child('modal');
    const router = new InputRouter(scene, { 'key:32': 'jump', 'mouse:0': 'jump' });
    const log: string[] = [];
    router.on('jump', ({ phase }) => void log.push('scene ' + phase), scene);
    router.on(
        'jump',
        ({ phase }) => {
            log.push('modal ' + phase);
            return true;
        },
        modal,
        2,
    );
    router.on('jump', ({ phase }) => void log.push('hud ' + phase), scene, 2);
    router.button('key:32', true);
    router.button('key:32', true);
    router.on('jump', ({ phase }) => void log.push('new ' + phase), scene, 5);
    router.button('key:32', false);
    router.button('key:32', false);
    modal.dispose();
    router.button('mouse:0', true);
    router.reset();
    assert.deepEqual(log, [
        'modal start',
        'modal end',
        'new start',
        'hud start',
        'scene start',
        'new cancel',
        'hud cancel',
        'scene cancel',
    ]);
    router.dispose();
    assert.equal(scene.inspect().cleanupCount, 0);
    assert.equal(scene.inspect().children.length, 0);
    assert.throws(() => router.on('jump', () => {}, scene), /FORGE_SCOPE_DISPOSED/);
});

it('safely cancels from within a callback and keeps nested blocks independent', () => {
    const root = new Scope();
    const modal = root.child('modal');
    const router = new InputRouter(root, { 'key:10': 'go' });
    const events: string[] = [];
    const off = router.on(
        'go',
        ({ phase }) => {
            events.push(phase);
            if (phase === 'start') router.block(modal);
        },
        root,
    );
    router.on('go', ({ phase }) => void events.push('late ' + phase), root);
    router.button('key:10', true);
    const unblock = router.block(root);
    modal.dispose();
    off();
    router.button('key:10', true);
    unblock();
    router.button('key:10', false);
    router.button('key:10', true);
    assert.deepEqual(events, ['start', 'cancel', 'late start']);
    root.dispose();
    assert.equal(router.blocked, true);
});

it('finishes cleanup for all listeners and devices even when one listener fails', () => {
    const root = new Scope();
    const router = new InputRouter(root, { 'key:1': 'act', 'pad:buttonSouth': 'act' });
    const received: string[] = [];
    router.on(
        'act',
        ({ phase }) => {
            if (phase === 'cancel') throw new Error('cleanup failed');
        },
        root,
    );
    router.on('act', ({ phase, control }) => void received.push(control + phase), root);
    router.button('key:1', true);
    router.button('pad:buttonSouth', true);
    assert.throws(() => router.block(root), /cleanup failed/);
    assert.equal(router.blocked, false);
    router.reset();
    assert.deepEqual(received, ['key:1start', 'pad:buttonSouthstart', 'key:1cancel', 'pad:buttonSouthcancel']);
    root.dispose();
});

it('normalizes analog input and cancels just the disconnected gamepad', () => {
    const root = new Scope();
    const router = new InputRouter(root, { 'pad:leftStick': 'move', 'key:1': 'go' }, { deadZone: 0.2 });
    const rec = router.record(root);
    router.button('key:1', true, 5);
    router.axis('pad:leftStick', 0.19, 0, 4);
    router.axis('pad:leftStick', 0.6, 0, 4);
    router.axis('pad:leftStick', 0.6, 0, 4);
    router.axis('pad:leftStick', 1, 1, 4);
    router.axis('pad:leftStick', 0, 1, 5);
    router.disconnectGamepad(5);
    router.axis('pad:leftStick', 0, 0, 4);
    router.axis('pad:leftStick', 0, 0, 4);
    router.button('key:1', false, 5);
    assert.deepEqual(
        rec.steps.map(({ action: { phase, id } }) => [phase, id]),
        [
            ['start', 5],
            ['start', 4],
            ['change', 4],
            ['start', 5],
            ['cancel', 5],
            ['end', 4],
            ['end', 5],
        ],
    );
    assert.ok(Math.abs(rec.steps[1].action.x - 0.5) < 1e-9);
    assert.equal(rec.steps[2].action.value, 1);
    root.dispose();
});

it('clears held keys when a gamepad disconnect opens a blocking dialog', () => {
    const root = new Scope();
    const dialog = root.child('disconnected');
    const router = new InputRouter(root, { 'pad:buttonStart': 'menu', 'key:1': 'hold' });
    const rec = router.record(root);
    router.on(
        'menu',
        ({ phase }) => {
            if (phase === 'cancel') router.block(dialog);
        },
        root,
    );
    router.button('key:1', true);
    router.button('pad:buttonStart', true);
    router.disconnectGamepad(0);
    dialog.dispose();
    router.button('key:1', true);
    assert.deepEqual(
        rec.steps.map(({ action }) => action.phase),
        ['start', 'start', 'cancel', 'cancel', 'start'],
    );
    root.dispose();
});

it('distinguishes taps, double taps, long holds and quick drags without delayed ghosts', () => {
    const root = new Scope();
    let now = 100;
    const router = new InputRouter(
        root,
        { tap: 'tap', doubleTap: 'double', hold: 'hold', drag: 'drag', swipe: 'swipe' },
        { nowMs: () => now },
    );
    const rec = router.record(root);
    function tap(x = 1) {
        router.pointer('down', 1, x, 0);
        router.pointer('up', 1, x, 0);
    }
    tap();
    now += 250;
    router.update();
    tap();
    tap();
    now += 251;
    router.update();
    router.pointer('down', 2, 1, 0);
    now += 500;
    router.update();
    router.update();
    router.pointer('up', 2, 1, 0);
    router.pointer('down', 2, 1, 0);
    router.pointer('move', 2, 10, 0);
    router.pointer('move', 2, 20, 0);
    router.pointer('up', 2, 101, 0);
    tap(50);
    router.reset();
    now += 501;
    router.update();
    assert.deepEqual(
        rec.steps.map(({ action }) => action.name + ' ' + action.phase),
        ['double trigger', 'tap trigger', 'hold trigger', 'drag start', 'drag change', 'drag end', 'swipe trigger'],
    );
    assert.equal(rec.steps[6].action.x, 100);
    assert.throws(() => router.pointer('down', 0, NaN, 1), /FORGE_INPUT_POINTER/);
    root.dispose();
});

it('drops the trailing swipe when a drag completion resets the router and installs another page', () => {
    const root = new Scope();
    const router = new InputRouter(root, { drag: 'drag', swipe: 'swipe' }, { nowMs: () => 0 });
    const page = root.child('old-page');
    const swipes: number[] = [];
    router.on(
        'drag',
        (event) => {
            if (event.phase !== 'end') return;
            router.reset();
            page.dispose();
            router.on(
                'swipe',
                (action) => {
                    swipes.push(action.x);
                },
                root,
            );
        },
        page,
    );
    const drag = (x: number) => {
        router.pointer('down', 1, 0, 0);
        router.pointer('move', 1, x, 0);
        router.pointer('up', 1, x, 0);
    };
    drag(60);
    drag(90);
    assert.deepEqual(swipes, [90]);
    root.dispose();
});

it('allows a virtual stick and pinch to own separate fingers and cancels replaced drags', () => {
    const root = new Scope();
    const router = new InputRouter(
        root,
        { stick: 'move', pinch: 'zoom', drag: 'pan', tap: 'tap' },
        { stick: { x: 0, y: 0, radius: 10 } },
    );
    const rec = router.record(root);
    router.pointer('down', 0, 0, 0);
    router.pointer('move', 0, 20, 0);
    router.pointer('down', 1, 30, 0);
    router.pointer('move', 1, 40, 0);
    router.pointer('down', 2, 50, 0);
    router.pointer('move', 2, 60, 0);
    router.pointer('cancel', 1, 40, 0);
    router.pointer('up', 2, 60, 0);
    router.pointer('up', 0, 20, 0);
    assert.deepEqual(
        rec.steps.map(({ action: a }) => [a.control, a.phase]),
        [
            ['stick', 'start'],
            ['stick', 'change'],
            ['drag', 'start'],
            ['drag', 'cancel'],
            ['pinch', 'start'],
            ['pinch', 'change'],
            ['pinch', 'cancel'],
            ['stick', 'end'],
        ],
    );
    assert.equal(rec.steps[1].action.x, 1);
    assert.equal(rec.steps[5].action.value, 2);
    assert.equal(rec.steps[7].action.value, 0);
    root.dispose();
});

it('records monotone relative time and replays the same action order and seed from a checkpoint', () => {
    const root = new Scope();
    const recorder = root.child('recorder');
    let now = 123;
    const router = new InputRouter(root, { 'key:1': 'jump', tap: 'tap' }, { nowMs: () => now });
    const rec = router.record(recorder);
    const capped = router.record(root, 2);
    router.button('key:1', true);
    now += 500;
    router.button('key:1', false);
    router.pointer('down', 2, 10, 20);
    router.pointer('up', 2, 10, 20);
    assert.equal(capped.overflow, true);
    assert.equal(capped.steps.length, 2);
    recorder.dispose();
    now += 50;
    router.button('key:1', true);
    router.reset();
    assert.equal(rec.overflow, false);
    assert.deepEqual(
        rec.steps.map((step) => step.atMs),
        [0, 500, 500],
    );
    const initial = { seed: 1, atMs: 0, state: 0 };
    const run = (steps: typeof rec.steps, start = initial) =>
        replayTrace(
            start,
            steps,
            (score, action, { random, deltaMs }) => score + action.value * random.int(50) + deltaMs,
        );
    const saved = run(rec.steps.slice(0, 1));
    assert.deepEqual(run(rec.steps.slice(1), saved), run(rec.steps));
    assert.deepEqual(run(JSON.parse(JSON.stringify(rec.steps))), run(rec.steps));
    now--;
    assert.throws(() => router.update(), /FORGE_INPUT_TIME/);
    root.dispose();
});

it('reproduces the live fixed-step state and seed from the same actions at different frame rates', () => {
    const initial = { state: { distance: 0, moving: false }, seed: 71, atMs: 0 };
    const stepMs = 10;
    function run(hz: number) {
        const owner = new Scope();
        const clock = new FixedStepClock({ fixedDeltaMs: stepMs });
        const router = new InputRouter(owner, { 'key:1': 'move' }, { nowMs: () => clock.elapsedSimMs });
        const recording = router.record(owner);
        const random = new SeededRandom(initial.seed);
        let distance = 0;
        let moving = false;
        router.on(
            'move',
            ({ phase }) => {
                moving = phase === 'start';
            },
            owner,
        );
        for (let quarter = 0; quarter < 4; quarter++) {
            for (let frame = 0; frame < hz / 4; frame++) {
                const { steps } = clock.step(1000 / hz);
                if (moving) for (let i = 0; i < steps; i++) distance += random.int(10);
            }
            router.button('key:1', quarter % 2 === 0);
        }
        owner.dispose();
        const end = replayTrace(initial, recording.steps, (state, action, frame) => {
            let distance = state.distance;
            if (state.moving) for (let i = 0; i < frame.deltaMs / stepMs; i++) distance += frame.random.int(10);
            return { distance, moving: action.phase === 'start' };
        });
        assert.deepEqual(end, { atMs: 1000, seed: random.state, state: { distance, moving } });
        return end;
    }
    assert.deepEqual(run(20), run(60));
    assert.deepEqual(run(60), run(144));
});
