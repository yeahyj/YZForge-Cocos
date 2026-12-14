import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { computed, createMiniGameStorageBackend, effect, signal, TransactionalPersistStore } from '@forge/core';
import { DiscreteEventClock, WaypointGraph } from '@forge/kits/simulation';
import { recordReplay, seekReplay, verifyReplay } from '@forge/kits/replay';
import { parseArgs } from 'node:util';
import { compareBench, numberOption, readReport, saveReport } from './performance.mjs';
import { normalizeLayout, VirtualListGeometry } from '../../assets/forge/runtime/virtual-list-layout';
import { NativeOrderedEventBridge } from '../../assets/forge/runtime/native-events';
import { QualityManager } from '../../assets/forge/runtime/hardware-quality';
import { NodePool } from '../../assets/forge/runtime/sprite-slot';

// 每轮都校验结果。避开机器相关的通过阈值，便于在同一台设备上比较两个版本。
const warmups = 5,
    samples = 15,
    results = {};
function measure(name, work) {
    const times = [];
    for (let i = 0; i < warmups + samples; i++) {
        const start = performance.now();
        work();
        if (i >= warmups) times.push(performance.now() - start);
    }
    results[name] = Number(times.sort((a, b) => a - b)[Math.floor(samples / 2)].toFixed(4));
}

function reactive() {
    for (const width of [12, 12000]) {
        const inputs = Array.from({ length: width }, (_, i) => signal(i));
        const reversed = signal(false);
        const expected = (width * (width - 1)) / 2;
        let runs = 0;
        const sub = effect(() => {
            const reverse = reversed();
            let sum = 0;
            for (let i = 0; i < width; i++) sum += inputs[reverse ? width - 1 - i : i]();
            assert.equal(sum, expected);
            runs++;
        });
        const count = width === 12 ? 10000 : 1;
        measure('signal.reverse.' + width + 'x' + count, () => {
            for (let i = 0; i < count; i++) reversed.set(!reversed.peek());
        });
        assert.equal(runs, 1 + count * (warmups + samples));
        sub.dispose();
        if (width === 12000)
            measure('signal.cold.12000', () => {
                const total = computed(() => inputs.reduce((sum, input) => sum + input(), 0));
                assert.equal(total(), expected);
            });
    }
}

function simulation() {
    measure('clock.sameTick.30000', () => {
        const clock = new DiscreteEventClock();
        for (let i = 0; i < 30000; i++) clock.scheduleAt(1, i);
        let next = 0;
        clock.step(1, (id) => id === next++);
        assert.equal(next, 30000);
        assert.equal(clock.pending, 0);
    });
    const graph = new WaypointGraph(
        Array.from({ length: 4001 }, (_, id) => ({
            id,
            x: id,
            y: 0,
            adjacent: id ? [] : Array.from({ length: 4000 }, (_, i) => i + 1),
        })),
        0,
    );
    measure('waypoints.star.4000', () => {
        assert.deepEqual(
            graph.route(0, 4000)?.map((point) => point.id),
            [0, 4000],
        );
    });
}

function ui() {
    const items = new Array(100000).fill(40);
    const fixed = new VirtualListGeometry(normalizeLayout({ itemWidth: 100, itemHeight: 40 }));
    const variable = new VirtualListGeometry(normalizeLayout({ itemWidth: 100, itemHeight: (item) => item }));
    variable.rebuild(items);
    measure('layout.fixed.100000x100', () => {
        let sum = 0;
        for (let i = 0; i < 100; i++) {
            fixed.rebuild(items);
            sum += fixed.itemRect(i).y;
        }
        assert.equal(sum, -198000);
    });
    measure('layout.variable.100000x2000', () => {
        let sum = 0;
        for (const h of [41, 40]) {
            for (let i = 0; i < 1000; i++) {
                variable.updateHeight(i, h);
                sum -= variable.itemRect(items.length - 1).y;
            }
        }
        assert.equal(sum, 8000920000);
    });
    const host = { setActive() {}, isDestroyed: () => false, removeFromParent() {}, destroyNode() {} };
    const pool = new NodePool(host, () => ({ name: 'cell' }), { maxCapacity: 10000 });
    const nodes = Array.from({ length: 10000 }, () => pool.acquire());
    measure('pool.returnAndBorrow.10000', () => {
        for (const node of nodes) pool.release(node);
        assert.equal(pool.availableCount, nodes.length);
        for (let i = 0; i < nodes.length; i++) nodes[i] = pool.acquire();
        assert.equal(pool.createdCount, nodes.length);
    });
    for (const node of nodes) pool.release(node);
    pool.dispose();
}

function platform() {
    let frame,
        now = 0;
    const clock = { epoch: 0, background: false, onStateChange: () => () => {}, monotonicMs: () => ++now };
    const bridge = new NativeOrderedEventBridge({
        clock,
        scheduleNextSafeFrame(cb) {
            frame = cb;
            return () => {};
        },
    });
    let arrived = 0;
    bridge.on('test', (event) => {
        assert.equal(event.payload, arrived++);
    });
    measure('native.dispatch.50000', () => {
        arrived = 0;
        for (let i = 0; i < 50000; i++) bridge.postFromNative({ type: 'test', payload: i });
        frame();
        assert.equal(arrived, 50000);
    });
    bridge.dispose();
    for (const windowSizeFrames of [60, 600]) {
        const manager = new QualityManager({ clock, windowSizeFrames });
        measure('quality.' + windowSizeFrames + 'x300000', () => {
            for (let i = 0; i < 300000; i++) manager.recordFrame(16 + (i % 4));
            assert.equal(manager.computeFramePercentiles().p95Ms, 19);
        });
        manager.dispose();
    }
}

// 通用账本压力测试独立运行。固定业务输入和时间，便于比较每轮跨桥读写量。
function ledger() {
    let metrics;
    measure('ledger.receipt.1000', () => {
        const files = new Map();
        let reads = 0,
            writes = 0,
            scans = 0,
            bytes = 0;
        const disk = createMiniGameStorageBackend({
            getStorageSync(key) {
                reads++;
                return files.get(key) ?? '';
            },
            setStorageSync(key, value) {
                bytes += Buffer.byteLength(value);
                writes++;
                files.set(key, value);
            },
            removeStorageSync(key) {
                files.delete(key);
            },
            getStorageInfoSync() {
                scans++;
                return { keys: [...files.keys()] };
            },
        });
        const store = TransactionalPersistStore.open(disk, 'bench:');
        const account = store.openLedger({
            ledgerId: 'inventory',
            initialState: () => 0,
            validateState: Number.isSafeInteger,
            nowMs: () => 1,
        });
        const commit = (id) =>
            store.commitReceipt(account, {
                orderId: 'award:' + id,
                channel: 'local',
                productId: 'item',
                payload: 1,
                applyState: (n) => n + 1,
            });
        for (let i = 1; i <= 1000; i++) assert.equal(commit(i).status, 'committed');
        const before = writes;
        for (const id of [1, 500, 1000]) assert.equal(commit(id).status, 'duplicate');
        assert.equal(account.getState(), 1000);
        assert.equal(writes, before);
        assert.equal(scans, 1);
        metrics = { reads, writes, bytes, scans, usedBytes: store.inspect().miniGame.usedBytes };
        store.dispose();
    });
    return metrics;
}

// 每步只移动一个实体，剩余实体保持不变。将快照之间的快进与整段验证分开计时。
function replay() {
    const initial = {
        atMs: 0,
        seed: 1234,
        state: Array.from({ length: 1000 }, (_, id) => ({ id, x: id % 25, y: Math.floor(id / 25), value: id })),
    };
    const steps = Array.from({ length: 300 }, (_, id) => ({ atMs: id * 16, action: id }));
    const reduce = (state, id) => {
        const next = state.slice();
        next[id] = { ...state[id], value: state[id].value + 1 };
        return next;
    };
    const tape = recordReplay(initial, steps, reduce, 60);
    measure('record300', () => assert.deepEqual(recordReplay(initial, steps, reduce, 60).checksums, tape.checksums));
    measure('verify300', () => assert.equal(verifyReplay(tape, reduce).state[299].value, 300));
    measure('seek299', () => {
        const { state } = seekReplay(tape, 299, reduce);
        assert.equal(state[298].value, 299);
        assert.equal(state[299].value, 299);
    });
    return { bytes: Buffer.byteLength(JSON.stringify(tape)), snapshots: tape.snapshots.length };
}

async function run() {
    const { values } = parseArgs({
        options: {
            sample: { type: 'string' },
            save: { type: 'string' },
            baseline: { type: 'string' },
            'max-regression': { type: 'string' },
            'noise-ms': { type: 'string' },
        },
    });
    if (values.sample !== undefined && !['orchard', 'replay'].includes(values.sample))
        throw Error('Unknown benchmark sample');
    const baseline = values.baseline === undefined ? undefined : readReport(values.baseline);
    const regression = numberOption(values, 'max-regression', 25);
    const noiseMs = numberOption(values, 'noise-ms', 0.2);
    let storage;
    if (values.sample === 'replay') storage = replay();
    else {
        const sample = values.sample ? await import('./samples/orchard-bench.mjs') : undefined;
        reactive();
        simulation();
        ui();
        platform();
        storage = sample ? sample.wallet(measure) : ledger();
    }
    const report = {
        schema: 'forge/bench/v1',
        suite: values.sample ?? 'framework',
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        warmups,
        samples,
        medianMs: results,
        storage,
    };
    const diagnostics = baseline === undefined ? [] : compareBench(report, baseline, regression, noiseMs);
    if (values.save !== undefined) saveReport(values.save, report, [values.baseline]);
    return { ...report, diagnostics, ok: diagnostics.length === 0 };
}

try {
    const report = await run();
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
} catch (error) {
    console.log(JSON.stringify({ ok: false, diagnostics: [error.message] }));
    process.exitCode = 1;
}
