import assert from 'node:assert/strict';
import { it } from 'node:test';
import { defineAssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { batch, effect, Scope, signal } from '@forge/core';
import { AssetCache, ViewBindings, ViewMotion } from '@forge/runtime';

it('tracks only sources, skips equivalent text and colors and writes no fields after close', () => {
    const scope = new Scope();
    const ui = new ViewBindings(scope);
    const value = signal(12);
    const incidental = signal(0);
    let reads = 0;
    let textWrites = 0;
    let colorWrites = 0;
    let text = '1';
    let tint = { r: 0, g: 1, b: 2, a: 255 };
    const label = {
        get string() {
            return text;
        },
        set string(value: string) {
            incidental();
            text = value;
            textWrites++;
        },
        get color() {
            return tint;
        },
        set color(value) {
            tint = value;
            colorWrites++;
        },
    };
    const toggle = {
        isChecked: false,
        setIsCheckedWithoutNotify(checked: boolean) {
            this.isChecked = checked;
        },
    };
    const button = { interactable: true };
    const node = { active: false };
    const eligible = () => value() > 20;
    ui.bindText(label, () => {
        reads++;
        return Math.floor(value() / 10);
    });
    ui.bindColor(label, () => ({ ...tint, r: eligible() ? 1 : 0 }));
    ui.bindVisible(node, eligible);
    ui.bindSelected(toggle, eligible);
    ui.bindEnabled(button, eligible);
    assert.deepEqual([textWrites, colorWrites, button.interactable], [0, 0, false]);
    value.set(15);
    batch(() => {
        value.set(20);
        value.set(21);
    });
    incidental.set(1);
    assert.deepEqual([text, textWrites, colorWrites, reads], ['2', 1, 1, 3]);
    scope.dispose();
    value.set(0);
    assert.deepEqual([toggle.isChecked, button.interactable, node.active, reads], [true, true, true, 3]);
});

it('binds immutable list snapshots once per reference, with virtual list item types inferred', () => {
    const scope = new Scope();
    const ui = new ViewBindings(scope);
    const data = signal<readonly number[]>([1]);
    const redraw = signal(0);
    const snapshots: (readonly number[])[] = [];
    ui.bindList({ setItems: (items) => snapshots.push(items) }, () => {
        redraw();
        return data();
    });
    redraw.set(1);
    data.set([1, 2]);
    scope.dispose();
    data.set([]);
    assert.deepEqual(snapshots, [[1], [1, 2]]);
});

it('shows the initial value immediately, clamps progress and retargets mid-flight from the current value', () => {
    const scope = new Scope();
    const frames = new Set<(ms: number) => void>();
    const ui = new ViewBindings(scope, scope, (step) => {
        frames.add(step);
        return () => frames.delete(step);
    });
    const label = { string: '' };
    const bar = { progress: 0.25 };
    const n = signal(0);
    const linear = { durationMs: 100, ease: (t: number) => t };
    ui.bindNumber(label, n, { ...linear, format: (value) => value.toFixed(1) });
    ui.bindProgress(bar, () => n() / 100, linear);
    assert.deepEqual([label.string, bar.progress, frames.size], ['0.0', 0, 0]);
    n.set(200);
    assert.equal(frames.size, 1);
    for (const step of frames) step(50);
    assert.deepEqual([label.string, bar.progress], ['100.0', 0.5]);
    n.set(-50);
    ui.motion.step(50);
    assert.deepEqual([label.string, bar.progress], ['25.0', 0.25]);
    ui.motion.step(50);
    assert.deepEqual([label.string, bar.progress, frames.size], ['-50.0', 0, 0]);
    n.set(40);
    scope.dispose();
    ui.motion.step(100);
    assert.deepEqual([label.string, bar.progress, frames.size], ['-50.0', 0, 0]);
});

const first = defineAssetKey('first', 'bundle', 'first', 'SpriteFrame');
const second = defineAssetKey('second', 'bundle', 'second', 'SpriteFrame');

function icons() {
    return new AssetCache({
        async load<K extends AssetKind>(key: { id: string }) {
            return { asset: key.id as unknown as AssetTypeMap[K], byteSize: 10 };
        },
        release() {},
    });
}

it('stops a binding when reading its source closes the view', () => {
    const owner = new Scope();
    const value = signal('visible');
    const label = { string: '' };
    new ViewBindings(owner).bindText(label, () => {
        const next = value();
        if (next === 'closed') owner.dispose();
        return next;
    });
    value.set('closed');
    assert.equal(label.string, 'visible');
});

it('retains the current sprite lease when a later cleanup resets its source before the exit transition', async () => {
    const cache = icons();
    const visual = new Scope();
    const owner = visual.child('business');
    const key = signal<typeof first | null>(first);
    const target = { name: 'icon', spriteFrame: 'template' as string | null };
    await cache.preload([first], owner);
    new ViewBindings(owner, visual).bindSprite(target, key, cache);
    owner.onDispose(() => key.set(null));
    owner.dispose();
    assert.equal(target.spriteFrame, 'first');
    assert.equal(cache.inspect().activeLeaseCount, 1);
    visual.dispose();
    assert.equal(target.spriteFrame, 'template');
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});

it('swaps leases, ignores equivalent keys and retains the displayed sprite through exit until visual release', async () => {
    const cache = icons();
    const owner = new Scope();
    const visual = new Scope();
    const ui = new ViewBindings(owner, visual);
    await cache.preload([first, second], owner);
    const key = signal<typeof first | null>(first);
    const writes: Array<string | null> = [];
    let frame: string | null = 'original';
    const target = {
        name: 'icon',
        get spriteFrame() {
            return frame;
        },
        set spriteFrame(value: string | null) {
            frame = value;
            writes.push(value);
            if (value === 'original') assert.equal(cache.inspect().activeLeaseCount, 1);
        },
    };
    ui.bindSprite(target, key, cache);
    const request = visual.inspect().children[0].id;
    key.set({ ...first });
    assert.equal(visual.inspect().children[0].id, request);
    key.set(null);
    key.set(second);
    owner.dispose();
    key.set(first);
    assert.deepEqual(writes, ['first', null, 'second']);
    assert.equal(cache.inspect().activeLeaseCount, 1);
    visual.dispose();
    assert.deepEqual(writes, ['first', null, 'second', 'original']);
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});

it('ignores cold results arriving after close and never overwrites an externally replaced sprite', async () => {
    const cache = icons();
    const owner = new Scope();
    const visual = new Scope();
    const target = { name: 'icon', spriteFrame: 'template' as string | null };
    new ViewBindings(owner, visual).bindSprite(target, () => first, cache);
    owner.dispose();
    await cache.whenIdle();
    assert.equal(target.spriteFrame, null);
    target.spriteFrame = 'external';
    visual.dispose();
    assert.equal(target.spriteFrame, 'external');
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});

it('supports pause, resume, individual cancellation and deterministic finish without idle frame listeners', () => {
    const owner = new Scope();
    let listeners = 0;
    const motion = new ViewMotion(owner, () => {
        listeners++;
        return () => listeners--;
    });
    const values: number[] = [];
    const first = motion.tween(0, 10, (n) => values.push(n), { durationMs: 100, ease: (t) => t });
    const second = motion.tween(0, 42, (n) => values.push(n));
    assert.equal(listeners, 1);
    motion.setPolicy({ timeScale: 0 });
    assert.equal(listeners, 0);
    motion.step(500);
    motion.setPolicy({ timeScale: 2 });
    motion.step(25);
    first.dispose();
    first.finish();
    second.finish();
    motion.step(200);
    assert.equal(values[0], 5);
    assert.equal(values[2], 42);
    assert.equal(values.length, 3);
    assert.deepEqual([first.active, second.active, listeners], [false, false, 0]);
    assert.throws(() => motion.setPolicy({ timeScale: NaN }), { code: 'FORGE_MOTION_SCALE' });
    owner.dispose();
});

it('catches up staggered items once in order, finishes under low quality and stops immediately on close', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const shown: string[] = [];
    const reveal = (item: string) => shown.push(item);
    const handle = motion.stagger(['a', 'b', 'c', 'd'], 20, reveal);
    assert.deepEqual(shown, ['a']);
    motion.step(45);
    assert.deepEqual(shown, ['a', 'b', 'c']);
    motion.setPolicy({ qualityTier: 'low' });
    assert.equal(handle.active, false);
    motion.stagger(['e', 'f'], 10, reveal);
    motion.setPolicy({ qualityTier: 'high', reducedMotion: true });
    motion.stagger(['g', 'h'], 50, (item) => {
        reveal(item);
        owner.dispose();
    });
    motion.step(1_000);
    assert.deepEqual(shown, [...'abcdefg']);
});

it('does not advance newly created tracks in the same frame and retires throwing callbacks', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const values: number[] = [];
    motion.tween(1, 2, (n) => {
        values.push(n);
        motion.tween(n, 3, (m) => values.push(m));
    });
    motion.step(500);
    assert.deepEqual(values, [2]);
    motion.step(500);
    assert.deepEqual(values, [2, 3]);
    const handle = motion.tween(1, 2, () => {
        throw Error('bad target');
    });
    const sibling = motion.tween(1, 4, (value) => values.push(value), { durationMs: 1 });
    assert.throws(() => motion.step(1), /bad target/);
    assert.equal(handle.active, false);
    assert.equal(sibling.active, false);
    assert.deepEqual(values, [2, 3, 4]);
    owner.dispose();
});

it('stops catch-up midway when a stagger callback cancels the sequence', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const shown: string[] = [];
    const sequence = motion.stagger(['a', 'b', 'c'], 20, (item) => {
        shown.push(item);
        if (item === 'b') sequence.dispose();
    });
    motion.step(1_000);
    assert.deepEqual(shown, ['a', 'b']);
    assert.equal(sequence.active, false);
    owner.dispose();
});

it('follows a quality signal without tracking getters inside host writes', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const quality = signal<'low' | 'high'>('high');
    const unrelated = signal(false);
    let renders = 0;
    let reads = 0;
    motion.bindPolicy(() => {
        reads++;
        return { qualityTier: quality() };
    });
    motion.tween(0, 1, () => {
        renders++;
        unrelated();
    });
    quality.set('low');
    unrelated.set(true);
    assert.deepEqual([renders, reads], [1, 2]);
    owner.dispose();
    quality.set('high');
    assert.equal(reads, 2);
});

it('isolates immediate, staggered, stepped and manually finished motion callbacks from an enclosing effect', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const input = signal(1);
    const unrelated = signal(0);
    let runs = 0;
    let renders = 0;
    const draw = () => {
        unrelated();
        renders++;
    };
    effect(() => {
        runs++;
        const n = input();
        motion.setPolicy({ qualityTier: 'low' });
        motion.tween(0, n, draw);
        motion.setPolicy({ qualityTier: 'high' });
        motion.tween(0, n, draw, { durationMs: 0 });
        motion.stagger([1, 2], 20, draw).finish();
        motion.tween(0, n, draw, { durationMs: 20 });
        motion.step(10);
        motion.step(10);
    }, owner);
    assert.equal(renders, 6);
    unrelated.set(1);
    assert.equal(runs, 1);
    input.set(2);
    assert.deepEqual([runs, renders], [2, 12]);
    owner.dispose();
});

it('detaches a host that immediately replays the final frame during registration', () => {
    const owner = new Scope();
    let attached = false;
    const motion = new ViewMotion(owner, (step) => {
        attached = true;
        step(500);
        return () => {
            attached = false;
        };
    });
    const animation = motion.tween(0, 1, () => owner.dispose());
    assert.equal(animation.active, false);
    assert.equal(attached, false);
});

it('plays feedback once per press and restores scale when reset or interrupted by scope teardown', () => {
    const owner = new Scope();
    const motion = new ViewMotion(owner);
    const factors: number[] = [];
    let sound = 0;
    let vibration = 0;
    const button = motion.bindPress((value) => factors.push(value), {
        scale: 0.9,
        playSound: () => sound++,
        vibrate: () => vibration++,
    });
    button.press();
    button.press();
    motion.step(100);
    button.release();
    motion.step(100);
    button.press();
    motion.step(100);
    button.reset();
    button.press();
    motion.step(100);
    owner.dispose();
    button.press();
    motion.step(100);
    assert.deepEqual([sound, vibration], [3, 3]);
    assert.deepEqual(factors, [0.9, 1, 0.9, 1, 0.9, 1]);
});
