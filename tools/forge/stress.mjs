import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { compareMetrics, numberOption, readReport, saveReport } from './performance.mjs';

const schema = 'forge/stress/v1';
const rows = 100000;
const warmups = 3;

function integer(values, name, fallback, maximum) {
    const value = numberOption(values, name, fallback);
    assert(Number.isSafeInteger(value) && value >= 1 && value <= maximum, 'Invalid --' + name);
    return value;
}

// 每轮检查，按指标保留首尾值和峰值。不能让压测工具自身的采样数组随轮数增长。
function observe(growth, sample, round) {
    for (const [key, value] of Object.entries(sample)) {
        assert(Number.isSafeInteger(value) && value >= 0, 'Invalid sample ' + key);
        const stat = (growth[key] ??= {
            first: value,
            last: value,
            peak: value,
            peakRound: round,
            increasingSteps: 0,
            net: 0,
        });
        if (value > stat.last) stat.increasingSteps++;
        if (value > stat.peak) {
            stat.peak = value;
            stat.peakRound = round;
        }
        stat.last = value;
        stat.net = value - stat.first;
    }
}

function inspectScopes(...roots) {
    const totals = { scopes: 0, cleanups: 0, tasks: 0 };
    function count(scope) {
        totals.scopes++;
        totals.cleanups += scope.cleanupCount;
        totals.tasks += scope.inFlightCount;
        scope.children.forEach(count);
    }
    roots.forEach(count);
    return totals;
}

function mountList(VirtualListEngine, host, owner) {
    const viewport = host.createNode('viewport');
    const content = host.createNode('content');
    const template = host.createNode('row');
    host.setSize(viewport, 320, 320);
    host.appendChild(viewport, content);
    host.appendChild(content, template);
    const list = new VirtualListEngine(host, viewport, content).mount({
        owner,
        source: { mode: 'embedded-template', templateNode: template },
        keyOf: (item) => item,
        layout: { itemWidth: 320, itemHeight: 32, overscanRows: 0 },
        maxCreatePerFrame: 0,
        bindSlot({ index, data, node, scope }) {
            assert.equal(index, data);
            node.labelText = String(index);
            scope.onDispose(() => {
                node.labelText = '';
            });
        },
    });
    list.setItems(Array.from({ length: rows }, (_, index) => index));
    return {
        scroll(round) {
            const before = list.inspect().bindCount;
            const middle = 1000 + ((round * 7919) % (rows - 2000));
            list.scrollToIndex(middle, 'start');
            assert.equal(list.inspect().scrollOffset, middle * 32);
            list.scrollToIndex(rows - 1, 'end');
            assert.equal(list.inspect().visibleEndIndex, rows - 1);
            list.scrollToOffset(0);
            const state = list.inspect();
            assert.equal(state.visibleStartIndex, 0);
            assert(state.activeSlotCount >= 10, 'Incomplete viewport after scrolling');
            assert(state.residentSlotCount <= 12, 'Virtual list pool exceeded the viewport budget');
            // 10 个完整行，边界行可能提前出现在窗口中。
            assert(state.bindCount - before >= 30 && state.bindCount - before <= 36, 'Unexpected list churn');
            return state.bindCount - before;
        },
        sample() {
            return { listNodes: content.children.length, slots: list.inspect().residentSlotCount };
        },
    };
}

async function exercise(rounds) {
    const [{ defineAssetKey, defineViewKey }, core, runtime, { createMemoryNodeHost }, { FaultStorage }] =
        await Promise.all([
            import('@forge/contracts'),
            import('@forge/core'),
            import('@forge/runtime'),
            import('../../tests/helpers/memory-node-host.ts'),
            import('../../tests/helpers/fault-storage.ts'),
        ]);
    const { Scope, SystemClockDriver, TransactionalPersistStore, batch, computed, createStopwatch, effect, signal } =
        core;
    const { AssetCache, UIManager, VirtualListEngine, createPlayerSessions, popupStep } = runtime;
    const root = new Scope('stress');
    core.enableReactiveInspection(root);
    const host = createMemoryNodeHost();
    const disk = new FaultStorage();
    const storage = root.own(TransactionalPersistStore.open(disk, 'stress:'));
    const marker = { id: 'progress', version: 1, defaultValue: () => 0, validate: Number.isSafeInteger };
    const icon = defineAssetKey('stress.icon', 'stress', 'icon', 'SpriteFrame');
    const page = defineViewKey('stress.page', 'page');
    const popup = defineViewKey('stress.popup', 'popup');
    const value = signal(0);
    const doubled = computed(() => value() * 2);
    let now = 0,
        gate,
        failure;
    const clock = new SystemClockDriver(
        false,
        () => now,
        () => now,
    );
    const counts = {
        pages: 0,
        popups: 0,
        listBindings: 0,
        effects: 0,
        sessions: 0,
        storageFaults: 0,
        resumes: 0,
        loads: 0,
        cancelled: 0,
        releases: 0,
    };
    const assets = root.own(
        new AssetCache({
            load() {
                counts.loads++;
                gate.started.resolve();
                return gate.loaded.promise;
            },
            release() {
                counts.releases++;
            },
        }),
    );
    const uiRoot = host.createNode('root');
    const ui = root.own(
        new UIManager({
            rootNode: uiRoot,
            host,
            assets,
            clock,
            onError: (error) => {
                failure ??= error;
            },
        }),
    );
    const app = createPlayerSessions(root, storage, ui);
    const list = mountList(VirtualListEngine, host, root);
    app.player.subscribe(() => {
        if (app.player()) counts.sessions++;
    }, root);
    ui.register({
        key: page,
        createView: () => ({
            node: host.createNode('page'),
            onMount() {
                counts.pages++;
            },
        }),
    });
    ui.register({
        key: popup,
        cachePolicy: 'keepOne',
        createView: () => ({
            node: host.createNode('popup'),
            onMount(session) {
                counts.popups++;
                void session.finish(session.params);
            },
        }),
    });

    let stage = 'setup';
    async function cycle(id) {
        stage = 'player';
        // FaultStorage 的调用轨迹只留当前轮。两个账号只写各自的一个双槽键。
        disk.arm();
        const player = app.switchPlayer('A');
        assert.equal(player.storage.get(marker), id - 1);
        const game = player.startGame();
        const options = { owner: game };
        const watch = createStopwatch(clock, game);
        const before = counts.effects;
        let rendered;
        effect(() => {
            counts.effects++;
            rendered = doubled();
        }, game);
        batch(() => {
            value.set(-id);
            value.set(id);
        });
        assert.equal(rendered, id * 2);
        assert.equal(counts.effects - before, 2);

        stage = 'windows';
        const home = await ui.navigate(page, id, { owner: player.scope });
        assert.equal(home.status, 'ready');
        const next = await ui.navigate(page, -id, options);
        assert.equal(next.status, 'ready');
        counts.listBindings += list.scroll(id);
        const sequence = await ui.sequence([popupStep(popup, id), popupStep(popup, -id)], options);
        assert.deepEqual(sequence, { status: 'completed', value: [id, -id] });
        assert.equal(await ui.back(), true);
        assert.equal((await next.result).status, 'cancelled');
        assert.equal(ui.history(page)[0].params, id);

        stage = 'background';
        now += 16;
        clock.setBackground(true);
        now += 60000;
        clock.setBackground(false);
        now += 17;
        assert.equal(watch(), 33);
        assert.equal(clock.epoch, id);
        counts.resumes++;

        stage = 'asset-start';
        gate = { started: Promise.withResolvers(), loaded: Promise.withResolvers() };
        const survivor = root.child('shared-asset');
        const cancelled = assert.rejects(assets.acquire(icon, game), { code: 'FORGE_SCOPE_DISPOSED' });
        const shared = assets.acquire(icon, survivor);
        await gate.started.promise;

        stage = 'storage-failure';
        player.storage.set(marker, id);
        disk.arm(({ op }, phase) => (op === 'set' && phase === 'before' ? 'fail' : undefined));
        assert.throws(() => app.switchPlayer('B'), { code: 'FORGE_STORAGE_WRITE_FAILED' });
        assert.equal(app.player(), player);
        assert.equal(game.disposed, false);
        counts.storageFaults++;
        disk.arm();
        const other = app.switchPlayer('B');
        assert.equal(other.storage.get(marker), id === 1 ? 0 : 1 - id);
        other.storage.set(marker, -id);
        assert.equal(game.disposed, true);
        assert.equal((await home.result).status, 'cancelled');
        value.set(0);
        assert.equal(counts.effects - before, 2, 'Expired effect still reacts');

        stage = 'asset-settle';
        gate.loaded.resolve({ asset: { id }, byteSize: 4096 });
        const [, lease] = await Promise.all([cancelled, shared]);
        counts.cancelled++;
        assert.equal(lease.asset.id, id);
        assets.onLowMemory();
        assert.equal(lease.released, false);
        survivor.dispose();
        assets.onLowMemory();
        await assets.whenIdle();
        assert.equal(lease.released, true);
        assert.equal(counts.loads, counts.cancelled, 'Shared requests should perform one physical load per round');
        assert.equal(counts.loads, counts.releases);

        stage = 'reopen';
        const reopened = app.switchPlayer('A');
        assert.equal(reopened.storage.get(marker), id);
        assert.equal(
            player.scope.commit(() => reopened.storage.set(marker, -1)),
            false,
        );
        app.logout();
        await root.whenSettled();
        assert.equal(app.player(), null);
        if (failure) throw failure;
    }

    const growth = {},
        memory = {};
    function checkpoint(round) {
        const stack = ui.inspect(),
            cache = assets.inspect();
        assert.equal(stack.pages.length + stack.popups.length + stack.queuedPopups + stack.pooledViews.length, 0);
        assert.equal(
            cache.activeLeaseCount + cache.inFlightCount + cache.queuedCount + cache.runningCount + cache.residentBytes,
            0,
        );
        assert.equal(storage.pendingCount, 0);
        const reactive = core.inspectReactivity();
        assert.equal(reactive.truncated, false, 'Reactive inspection exceeded capacity');
        assert.equal(reactive.effects + reactive.computed, 0, 'Expired reactive graph');
        assert.equal(reactive.subscriptions, 1, 'Only the application player observer should remain');
        const sample = {
            ...inspectScopes(root.inspect(), ui.inspectScopes()),
            ...list.sample(),
            reactiveEdges: reactive.edges.length,
            subscriptions: reactive.subscriptions,
            windowNodes: uiRoot.children.reduce((n, layer) => n + layer.children.length, 0),
            leases: cache.activeLeaseCount,
            assetBytes: cache.residentBytes,
            diskKeys: disk.files.size,
        };
        assert.equal(sample.tasks, 0, 'Scope still tracks pending work');
        assert.equal(sample.windowNodes, 0, 'Window nodes survived disposal and low memory');
        assert.equal(sample.diskKeys, 4, 'Expected one dual-slot key per player');
        observe(growth, sample, round);
        if (round % Math.ceil(rounds / 64) === 0 || round === rounds) {
            // node --expose-gc 可单独测量回收后的留存，且不与自然回收的计时基线混用。
            if (typeof globalThis.gc === 'function') globalThis.gc();
            const { heapUsed, rss } = process.memoryUsage();
            observe(memory, { heapUsed, rss }, round);
            parentPort.postMessage({ checkpoint: round });
        }
    }

    let round = 0;
    try {
        for (let i = 1; i <= warmups; i++) await cycle(i);
        for (const name of Object.keys(counts)) counts[name] = 0;
        checkpoint(0);
        const start = performance.now();
        for (round = 1; round <= rounds; round++) {
            await cycle(round + warmups);
            // 排空 Node 本轮的定时器和 Promise 拒绝跟踪，避免长时间只在微任务队列循环。
            if (round % 32 === 0 || round === rounds) await nextTurn();
            stage = 'checkpoint';
            checkpoint(round);
        }
        const elapsedMs = performance.now() - start;
        assert.equal(counts.pages, rounds * 2);
        assert.equal(counts.popups, rounds * 2);
        assert.equal(counts.sessions, rounds * 3);
        return {
            schema,
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            rows,
            rounds,
            warmups,
            counts,
            growth,
            collection: typeof globalThis.gc === 'function' ? 'forced' : 'natural',
            memory,
            timing: { elapsedMs, meanMs: elapsedMs / rounds },
        };
    } catch (error) {
        throw Error('Round ' + round + ' (' + stage + '): ' + error.message, { cause: error });
    } finally {
        disk.arm();
        root.dispose();
        assert.equal(uiRoot.children.length, 0);
        assert.equal(root.inspect().children.length, 0);
        assert.equal(root.inspect().cleanupCount, 0);
    }
}

// 独立线程允许主线程终止没有让出事件循环的故障，不依赖场景自身的异步回调。
async function sample(rounds, timeoutMs) {
    const worker = new Worker(new URL(import.meta.url), {
        workerData: { schema, rounds },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
        execArgv: ['--import', new URL('./register-tests.mjs', import.meta.url).href],
    });
    let timer,
        completed = 0;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(
                () => reject(Error('Stress timeout after ' + timeoutMs + ' ms, last checkpoint ' + completed)),
                timeoutMs,
            );
            worker.on('message', (message) => {
                if (message.checkpoint !== undefined) completed = message.checkpoint;
                else resolve(message.report);
            });
            worker.once('error', reject);
            worker.once('exit', (code) => reject(Error('Stress worker exited without a result: ' + code)));
        });
    } finally {
        clearTimeout(timer);
        await worker.terminate();
    }
}

function thresholds(options) {
    return {
        regression: numberOption(options, 'max-regression', 25),
        noiseMs: numberOption(options, 'noise-ms', 0.05),
        heapBytes: numberOption(options, 'max-heap-growth-mib', Infinity) * 1024 * 1024,
    };
}

/** 与同一执行环境下的合格基线比较。结构性残留在任意一轮上升都应调查。
 * @param {unknown} [baseline]
 */
export function evaluateStress(report, baseline = undefined, limits = thresholds({})) {
    const diagnostics = [];
    for (const [key, stat] of Object.entries(report.growth)) {
        if (stat.peak > stat.first)
            diagnostics.push({ metric: 'growth.' + key, round: stat.peakRound, current: stat.peak, limit: stat.first });
    }
    const current = report.memory.heapUsed.net;
    if (current > limits.heapBytes)
        diagnostics.push({ metric: 'memory.heapUsed.net', current, limit: limits.heapBytes });
    if (baseline !== undefined) {
        for (const key of ['schema', 'node', 'platform', 'arch', 'rows', 'rounds', 'warmups', 'collection']) {
            assert.equal(baseline?.[key], report[key], 'Incompatible baseline ' + key);
        }
        assert.equal(baseline.ok, true, 'Expected a passing stress baseline');
        assert.deepEqual(report.counts, baseline.counts, 'Different stress workloads');
        const peaks = ({ growth }) =>
            Object.fromEntries(Object.entries(growth).map(([name, stat]) => [name, stat.peak]));
        compareMetrics(peaks(report), peaks(baseline), 0, 0, diagnostics, 'peak');
        compareMetrics(
            report.timing.meanMs,
            baseline.timing?.meanMs,
            limits.regression,
            limits.noiseMs,
            diagnostics,
            'timing.meanMs',
        );
    }
    return { ...report, diagnostics, ok: !diagnostics.length };
}

/** 运行通用压力场景，参数格式与命令行一致。 */
export async function runStress(options = {}) {
    const rounds = integer(options, 'rounds', 1000, 10000000);
    const timeout = integer(options, 'timeout-ms', 120000, 2147483647);
    const limits = thresholds(options);
    const baseline = options.baseline === undefined ? undefined : readReport(options.baseline);
    const result = evaluateStress(await sample(rounds, timeout), baseline, limits);
    if (options.output !== undefined) saveReport(options.output, result, [options.baseline]);
    return result;
}

if (!isMainThread && workerData?.schema === schema) {
    parentPort.postMessage({ report: await exercise(workerData.rounds) });
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const names = [
            'rounds',
            'timeout-ms',
            'output',
            'baseline',
            'max-regression',
            'noise-ms',
            'max-heap-growth-mib',
        ];
        const { values } = parseArgs({ options: Object.fromEntries(names.map((key) => [key, { type: 'string' }])) });
        const report = await runStress(values);
        console.log(JSON.stringify(report, null, 2));
        if (!report.ok) process.exitCode = 1;
    } catch (error) {
        console.log(JSON.stringify({ ok: false, diagnostics: [error.message] }));
        process.exitCode = 1;
    }
}
