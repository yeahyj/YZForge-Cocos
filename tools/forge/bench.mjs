import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { computed, effect, signal, TransactionalPersistStore } from '@forge/core';
import { DiscreteEventClock, WaypointGraph } from '@forge/kits/simulation';
import { ShopItem, ShopShelf, ShopCardStyle, CurrencyId } from '@code/shared/contracts/cfg/schema';
import { AccountStore } from '../../assets/code/lobby/account/AccountStore';
import { normalizeLayout, VirtualListGeometry } from '../../assets/forge/runtime/virtual-list-layout';
import { NativeOrderedEventBridge } from '../../assets/forge/runtime/native-events';
import { QualityManager } from '../../assets/forge/runtime/hardware-quality';
import { NodePool } from '../../assets/forge/runtime/sprite-slot';

// 每轮都校验结果。避开机器相关的通过阈值，便于在同一台设备上比较两个版本。
const warmups = 2,
    samples = 7,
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

function wallet() {
    const item = new ShopItem({
        id: 2001,
        title: 'x',
        subtitle: '',
        badge: '',
        shelf: ShopShelf.FEATURED,
        cardStyle: ShopCardStyle.FEATURED_BANNER,
        sort: 10,
        iconKey: 'diamond',
        payment: { $type: 'PayCurrency', currency: CurrencyId.GOLD, amount: 1 },
        reward: { currency: CurrencyId.DIAMOND, amount: 50 },
        rules: [{ $type: 'RuleFirstBonus', multiplier: 2 }],
    });
    let bytes = 0,
        wal = 0,
        reads = 0,
        walWrites = 0;
    measure('ledger.purchase.1000', () => {
        const files = new Map();
        const disk = {
            getItem(key) {
                reads++;
                return files.get(key) ?? null;
            },
            setItem(key, value) {
                bytes += Buffer.byteLength(value);
                if (key.endsWith('@wal')) {
                    wal += Buffer.byteLength(value);
                    walWrites++;
                }
                files.set(key, value);
            },
            removeItem(key) {
                files.delete(key);
            },
        };
        const account = new AccountStore(TransactionalPersistStore.open(disk, 'bench:'));
        account.settleBattleReward(0, 5000);
        const gold = account.gold(),
            diamonds = account.diamonds();
        bytes = wal = reads = walWrites = 0;
        for (let i = 0; i < 1000; i++) assert.equal(account.purchase(item).status, 'purchased');
        assert.deepEqual([account.gold(), account.diamonds()], [gold - 1000, diamonds + 50050]);
    });
    return { reads, bytes, walBytes: wal, walWrites };
}

reactive();
simulation();
ui();
platform();
const storage = wallet();
console.log(
    JSON.stringify(
        { node: process.version, platform: process.platform, warmups, samples, medianMs: results, storage },
        null,
        2,
    ),
);
