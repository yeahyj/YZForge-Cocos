import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { defineAssetKey, defineViewKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import {
    Scope,
    SystemClockDriver,
    TransactionalPersistStore,
    batch,
    signal,
    enableReactiveInspection,
    inspectReactivity,
} from '@forge/core';
import { AssetCache, RuntimeTelemetry, UIManager, createPlayerSessions } from '@forge/runtime';
import { createPreviewMonitor } from '../assets/forge/runtime/preview-snapshot.ts';
import { runForgeCli } from '../tools/forge/cli.mjs';
import { installPanel } from '../tools/forge/devtools.mjs';
import { createViews } from '../assets/forge/runtime/preview-views.ts';
import { withInspector, inspectPreview } from '../tools/forge/inspect.mjs';
import { FaultStorage } from './helpers/fault-storage.ts';
import { createMemoryNodeHost } from './helpers/memory-node-host.ts';

function setup() {
    const owner = new Scope('app');
    const host = createMemoryNodeHost();
    const telemetry = new RuntimeTelemetry();
    const child = defineAssetKey('ui/atlas-mini', 'pack', 'private-path', 'JsonAsset');
    const assets = owner.own(
        new AssetCache(
            {
                dependencies: (key) => (key.id === 'ui.panel' ? [child] : []),
                async load<K extends AssetKind>() {
                    return { asset: {} as AssetTypeMap[K], byteSize: 64 };
                },
                release() {},
            },
            { telemetry },
        ),
    );
    const ui = owner.own(
        new UIManager({ rootNode: host.createNode('root'), host, assets, clock: new SystemClockDriver(), telemetry }),
    );
    const storage = owner.own(TransactionalPersistStore.open(new FaultStorage(), 'test:'));
    const sessions = createPlayerSessions(owner, storage, ui);
    const clock = { now: 0, background: false, epoch: 0 };
    const source = {
        now: () => clock.now,
        appScope: () => owner.inspect(),
        uiScope: () => ui.inspectScopes(),
        player: sessions.player,
        ui: () => ui.inspect(),
        owners: () => ui.inspectViewOwners(),
        assets: () => assets.inspect(),
        resources: () => assets.inspectResources(),
        reactivity: inspectReactivity,
        storage,
        clock,
        platform: { os: 'test', platform: 'test', browser: true, native: false },
        memory: { tier: 'medium' as const, areWarmupsHalted: false },
    };
    const monitor = owner.own(createPreviewMonitor(source));
    enableReactiveInspection(owner);
    return { owner, host, assets, ui, clock, monitor, source, ...sessions };
}

it('correlates input locks, session health, resources, scopes and graph edges without disclosing user content', async (t) => {
    const { owner, host, assets, ui, monitor, switchPlayer } = setup();
    t.after(() => owner.dispose());
    const before = monitor.snapshot();
    assert.equal(before.player, null);
    const player = switchPlayer('private-account', 'private-slot');
    signal('private-value').subscribe(() => {}, player.scope);
    player.storage
        .openLedger({
            ledgerId: 'private-ledger',
            initialState: () => 0,
            validateState: (v): v is number => typeof v === 'number',
        })
        .prepareOrder({
            orderId: 'private-order',
            channel: 'local',
            productId: 'private-product',
            payload: 'private-payload',
        });
    const leaseScope = player.scope.child('private-holder');
    await assets.acquire(defineAssetKey('ui.panel', 'pack', 'private-path', 'JsonAsset'), leaseScope);
    await assets.acquire(defineAssetKey('avatar.private-account', 'pack', 'private-url', 'JsonAsset'), leaseScope);
    const page = defineViewKey<string, void, 'page'>('ui.page', 'page');
    const dialog = defineViewKey<void, void, 'popup'>('ui.confirm', 'popup');
    const createView = () => ({ node: host.createNode('private-name'), onMount() {} });
    ui.register({ key: page, createView });
    ui.register({ key: dialog, createView });
    await ui.navigate(page, 'private-param', { owner: player.scope });
    const open = player.open(dialog);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const task = leaseScope.guardAsync(Promise.resolve());
    let reads = 0;
    monitor.probe('signals', () => {
        reads++;
        return { score: 'private-value' };
    });
    monitor.probe('private-probe', () => {
        throw Error('private-error');
    });
    const state = monitor.snapshot();
    assert.equal(JSON.stringify(state).includes('private-'), false);
    assert.equal(reads, 0);
    assert.equal(state.player?.scopeId, player.scope.id);
    assert.equal(state.player?.slot, 'custom');
    assert.equal(state.player?.storage.pendingReceiptCount, 1);
    assert.equal(state.ui.input.focused, state.ui.popups[0].instanceId);
    assert.deepEqual(state.ui.input.locked, [state.ui.pages[0].instanceId]);
    assert.equal(state.diagnostics.locks[0].by, state.ui.popups[0].instanceId);
    assert.equal(state.counts.tasks, 1);
    assert.equal(state.counts.subscriptions, 1);
    assert.equal(state.reactivity.edges.length, 1);
    const panel = state.resources.items.find(({ id }) => id === 'ui.panel');
    assert.deepEqual(panel?.owners, [{ id: leaseScope.id, leases: 1, waiters: 0 }]);
    assert.deepEqual(panel?.dependencies, ['ui/atlas-mini']);
    assert.equal(state.growth.delta.windows, 2);
    const { tabs, top } = createViews([], () => ({ atMs: 0, counts: before.counts }));
    assert.equal(top(state), dialog.id);
    for (const render of Object.values(tabs)) {
        const content = render(state);
        assert.ok(content.length);
        assert.doesNotMatch(JSON.stringify(content), /private-/);
    }
    assert.equal(reads, 0);
    assert.equal(monitor.matchesSignal('score', 'private-value'), true);
    assert.equal(reads, 1);
    await task;
    leaseScope.dispose();
    assert.equal(monitor.snapshot().counts.tasks, 0);
    assert.equal(monitor.snapshot().resources.items.find(({ id }) => id === 'ui.panel')?.activeLeases, 0);
    assert.equal(panel?.activeLeases, 1);
    owner.dispose();
    await open;
    assert.equal(monitor.matchesSignal('score', 'private-value'), false);
});

it('attributes prefab, preload and prepare leases during opening, pooling and cancellation', async (t) => {
    const { owner, ui, assets, host, monitor } = setup();
    t.after(() => owner.dispose());
    const page = defineViewKey<void, void, 'page'>('ui.page', 'page');
    const data = defineAssetKey('ui.data', 'pack', 'data', 'JsonAsset');
    const config = defineAssetKey('ui.config', 'pack', 'config', 'JsonAsset');
    let resume!: () => void;
    ui.register({
        key: page,
        cachePolicy: 'keepOne',
        prefab: defineAssetKey('ui.prefab', 'pack', 'page', 'Prefab'),
        preloadAssets: [data],
        async prepare(scope) {
            await assets.acquire(config, scope);
            await new Promise<void>((resolve) => {
                resume = resolve;
            });
        },
        createView: () => ({ node: host.createNode('page'), onMount() {} }),
    });
    const holdings = () =>
        monitor
            .snapshot()
            .diagnostics.holdings.map((h) => [h.id, h.instance])
            .sort();
    for (const cancel of [false, true]) {
        const request = owner.child('open');
        const result = ui.navigate(page, undefined, { owner: request });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const pending = ui.inspect().pages[0];
        assert.equal(pending.state, 'preparing');
        const expected = ['ui.config', 'ui.data', 'ui.prefab'].map((id) => [id, pending.instanceId]);
        assert.deepEqual(holdings(), expected);
        if (cancel) request.dispose();
        resume();
        assert.equal((await result).status, cancel ? 'cancelled' : 'ready');
        if (!cancel) {
            assert.deepEqual(holdings(), expected);
            await ui.closeView(page);
            assert.deepEqual(holdings(), [['ui.prefab', undefined]]);
        }
    }
    assert.deepEqual(holdings(), []);
    assert.deepEqual(ui.inspectViewOwners(), []);
});

it('attributes nested leases, marks sustained growth and redacts earlier timeline events', async (t) => {
    const { owner, monitor, ui, assets, host, clock, switchPlayer } = setup();
    t.after(() => owner.dispose());
    const page = defineViewKey<void, void, 'page'>('ui.page', 'page');
    const key = defineAssetKey('ui.card', 'pack', 'private-location', 'JsonAsset');
    let loading: Promise<unknown> | undefined;
    ui.register({
        key: page,
        createView: () => ({
            node: host.createNode('root'),
            onMount(session) {
                loading = assets.acquire(key, session.scope.child('private-holder'));
            },
        }),
    });
    await ui.navigate(page, undefined, { owner });
    assert.ok(loading);
    await loading;
    const first = monitor.snapshot();
    assert.equal(first.diagnostics.holdings[0].view, page.id);
    assert.equal(first.diagnostics.holdings[0].instance, first.ui.pages[0].instanceId);
    assert.equal(first.diagnostics.issues.length, 0);
    for (let i = 0; i < 2; i++) {
        clock.now += 1000;
        owner.child('child');
        monitor.snapshot();
    }
    const growth = monitor.snapshot().diagnostics;
    assert.ok(growth.issues.some((issue) => issue.code === 'POSSIBLE_LEAK' && issue.subject === 'scopes'));
    monitor.diagnostics.input({ view: page.id, control: 'btn_secret', item: 'secret' }, first.ui.pages[0].instanceId);
    monitor.diagnostics.fault('error', 41);
    await ui.closeView(page);
    switchPlayer('secret');
    const report = monitor.snapshot().diagnostics;
    assert.equal(report.holdings.length, 0);
    assert.ok(report.timeline.some((e) => e.kind === 'window.removed'));
    assert.equal(report.faults[0].line, 41);
    assert.ok(report.issues.some((i) => i.code === 'RUNTIME_ERROR'));
    assert.doesNotMatch(JSON.stringify(report), /private-|secret/);
});

it('keeps short item keys consistent with recording and rechecks privacy on every export', (t) => {
    const { owner, monitor, switchPlayer } = setup();
    t.after(() => owner.dispose());
    for (const item of ['1001', '1002', '1234567', 'token', 'invalid key'])
        monitor.diagnostics.input({ view: 'ui.shop', control: 'btn_goods', item }, 2);
    const items = () =>
        monitor
            .snapshot()
            .diagnostics.timeline.filter((e) => e.kind === 'click')
            .map((e) => e.item);
    const before = items();
    assert.deepEqual(before.slice(0, 2), ['1001', '1002']);
    for (const id of before.slice(2)) assert.match(id!, /^#\d+$/);
    switchPlayer('1001');
    const after = items();
    assert.match(after[0]!, /^#\d+$/);
    assert.equal(after[1], '1002');
});

it('matches real views without exposing redacted names or treating aliases as replay identifiers', async (t) => {
    const { owner, monitor, ui, host, switchPlayer } = setup();
    t.after(() => owner.dispose());
    const player = switchPlayer('main');
    const page = defineViewKey<void, void, 'page'>('lobby.main', 'page');
    ui.register({ key: page, createView: () => ({ node: host.createNode('main'), onMount() {} }) });
    await ui.navigate(page, undefined, { owner: player.scope });
    const alias = monitor.snapshot().ui.pages[0].viewId;
    assert.match(alias, /^#\d+$/);
    assert.equal(monitor.matchesView(page.id, 'absent'), false);
    assert.equal(monitor.matchesView(page.id, 'view'), true);
    assert.equal(monitor.matchesView(alias, 'view'), false);
    await ui.closeView(page);
    assert.equal(monitor.matchesView(page.id, 'absent'), true);
});

it('keeps two-segment resource slugs in references and timings without exposing URLs, files or player names', async (t) => {
    const { owner, assets, monitor, switchPlayer } = setup();
    t.after(() => owner.dispose());
    const player = switchPlayer('private-account', 'private-slot');
    const safe = ['lobby/home-prefab', 'map-v2/tile-7'];
    const unsafe = [
        'lobby/avatar.png',
        'lobby/a/b',
        'home/abc?id=31',
        'https://game.test',
        'lobby/API',
        'lobby/1x',
        'lobby/user1234567',
        'lobby/api-token',
        'lobby/private-account',
        'private-slot/items',
    ];
    for (const id of [...safe, ...unsafe])
        await assets.acquire(defineAssetKey(id, 'pack', 'prefabs/HiddenPath', 'JsonAsset'), player.scope);
    const state = monitor.snapshot();
    const shown = state.resources.items.map((item) => item.id);
    const timings = state.assets.timings.map((timing) => timing.key);
    for (const key of safe) {
        assert.ok(shown.includes(key));
        assert.ok(timings.includes(key));
    }
    assert.equal(shown.filter((id) => id.startsWith('#')).length, unsafe.length);
    assert.deepEqual(timings.slice().sort(), shown.slice().sort());
    const json = JSON.stringify(state);
    for (const id of [...unsafe, 'prefabs/HiddenPath']) assert.equal(json.includes(id), false);
});

it('redacts old account and slot names even if the first snapshot is requested after a player switch', async (t) => {
    const { owner, assets, monitor, switchPlayer } = setup();
    t.after(() => owner.dispose());
    const first = switchPlayer('oldplayer', 'oldslot');
    for (const id of ['lobby/oldplayer', 'lobby/oldslot', 'lobby/home-prefab'])
        await assets.acquire(defineAssetKey(id, 'pack', 'location', 'JsonAsset'), first.scope);
    switchPlayer('newplayer');
    const state = monitor.snapshot();
    assert.equal(state.resources.items.length, 3);
    assert.equal(monitor.controlName('lbl_oldplayer'), null);
    assert.equal(monitor.controlName('btn_oldslot'), null);
    assert.equal(monitor.controlName('btn_open'), 'btn_open');
    assert.doesNotMatch(JSON.stringify(state), /oldplayer|oldslot|newplayer/);
    assert.ok(state.resources.items.some((item) => item.id === 'lobby/home-prefab'));
});

it('redacts every login inside a batch while player subscribers still receive only the final state', async (t) => {
    const { owner, assets, monitor, switchPlayer, player, logout } = setup();
    t.after(() => owner.dispose());
    const seen: Array<string | undefined> = [];
    player.subscribe(() => seen.push(player.peek()?.playerId), owner);
    const leases = batch(() => {
        const first = switchPlayer('alice', 'slotone');
        const loads = [first.playerId, first.slot].map((id) =>
            assets.acquire(defineAssetKey('avatar.' + id, 'pack', 'path', 'JsonAsset'), owner),
        );
        switchPlayer('bob', 'slottwo');
        return loads;
    });
    await Promise.all(leases);
    assert.deepEqual(seen, ['bob']);
    batch(() => {
        switchPlayer('carol');
        logout();
    });
    assert.deepEqual(seen, ['bob', undefined]);
    const snapshot = monitor.snapshot();
    assert.equal(snapshot.resources.items.length, 2);
    assert.equal(snapshot.assets.timings.length, 2);
    assert.doesNotMatch(JSON.stringify(snapshot), /alice|slotone|bob|slottwo|carol/);
    for (const name of ['alice', 'slotone', 'bob', 'slottwo', 'carol'])
        assert.equal(monitor.controlName('btn_' + name), null);
    assert.equal(monitor.controlName('btn_home'), 'btn_home');
});

it('isolates login fingerprints by app and registers the current login for a late monitor', (t) => {
    const first = setup();
    const other = setup();
    t.after(() => first.owner.dispose());
    t.after(() => other.owner.dispose());
    first.switchPlayer('alice');
    const late = createPreviewMonitor(first.source);
    assert.equal(late.controlName('btn_alice'), null);
    assert.equal(other.monitor.controlName('btn_alice'), 'btn_alice');
    late.dispose();
    const seen: Array<string | null> = [];
    first.player.subscribe(() => seen.push(first.monitor.controlName('btn_bob')), first.owner);
    first.switchPlayer('bob');
    assert.deepEqual(seen, [null]);
    assert.equal(other.monitor.controlName('btn_bob'), 'btn_bob');
});

it('bounds growth and frame samples, skips background gaps and handles unavailable storage', (t) => {
    const { owner, source, clock, monitor } = setup();
    t.after(() => owner.dispose());
    monitor.recordFrame();
    for (let i = 0; i < 250; i++) {
        clock.now += 16;
        monitor.recordFrame();
    }
    clock.background = true;
    clock.now += 60000;
    monitor.recordFrame();
    clock.background = false;
    monitor.recordFrame();
    for (let i = 0; i < 75; i++) {
        clock.now += 1000;
        monitor.snapshot();
    }
    const state = monitor.snapshot();
    assert.equal(state.frame.frames, 250);
    assert.equal(state.frame.samples.length, 180);
    assert.equal(state.frame.p95Ms, 16);
    assert.equal(state.frame.maxMs, 16);
    assert.equal(state.growth.samples.length, 60);
    assert.equal(state.growth.sinceMs, 59000);
    state.frame.samples.length = 0;
    state.growth.samples.length = 0;
    assert.equal(monitor.snapshot().frame.samples.length, 180);
    assert.equal(monitor.snapshot().growth.samples.length, 60);
    const fallback = owner.own(
        createPreviewMonitor({
            ...source,
            storage: {
                inspect() {
                    throw Error('private-path');
                },
            },
        }),
    );
    assert.deepEqual(fallback.snapshot().storage, { state: 'unavailable' });
    fallback.probe('signals', () => {
        throw Error('private-error');
    });
    assert.equal(fallback.matchesSignal('score', 1), false);
});

it('queries the live project over the fixed read-only bridge and never reads a label value', async (t) => {
    const { owner, monitor, clock } = setup();
    t.after(() => owner.dispose());
    const root = await mkdtemp(join(tmpdir(), 'forge-devtools-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'forge.config.json'), '{}');
    const url = 'http://localhost:7456/';
    let failed = false;
    const scene = {
        getComponentInChildren: () => null,
        getComponentsInChildren: (kind: string) =>
            kind === 'Button'
                ? [{ enabledInHierarchy: true, interactable: true, node: { name: 'btn_ok' } }]
                : [
                      {
                          enabledInHierarchy: true,
                          node: { name: 'lbl_name' },
                          get string() {
                              throw Error('private-content');
                          },
                      },
                  ],
    };
    const evaluate = async (expression: string) => {
        if (failed) throw Error('private-error');
        return runInNewContext(expression, {
            document: { querySelector: () => null },
            cc: { Canvas: 'Canvas', Button: 'Button', Label: 'Label', director: { getScene: () => scene } },
            __FORGE_DEVTOOLS__: {
                snapshot: () => monitor.snapshot(),
                controlName: (name: string) => monitor.controlName(name),
                controls: () => ({ describe: (node: { name: string }) => ({ view: 'demo', control: node.name }) }),
            },
        });
    };
    await withInspector(root, { url, readPreview: evaluate }, async () => {
        const report = await runForgeCli(['inspect', '--url', url], root);
        assert.deepEqual(report.diagnostics, []);
        const summary: Record<string, unknown> = report.summary;
        assert.equal(summary.connection, 'devtools');
        assert.deepEqual(summary.buttons, [{ name: 'btn_ok', view: 'demo', control: 'btn_ok' }]);
        assert.deepEqual(summary.labels, [{ name: 'lbl_name', view: 'demo', control: 'lbl_name' }]);
        clock.now = 3000;
        assert.equal((await inspectPreview(root)).app.uptimeMs, 3000);
        await assert.rejects(inspectPreview(root, { url: 'http://localhost:9999/' }), /different preview URL/);
        await assert.rejects(inspectPreview(root, { url: 'https://example.com/' }), /localhost/);
        failed = true;
        await assert.rejects(inspectPreview(root), /no readable snapshot/);
    });
});

it('reads an exported diagnostic locally, omitting messages, probe values and replay contents', async (t) => {
    const { owner, monitor } = setup();
    t.after(() => owner.dispose());
    const root = await mkdtemp(join(tmpdir(), 'forge-report-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'forge.config.json'), '{}');
    monitor.diagnostics.fault('error', 83);
    const snapshot = monitor.snapshot();
    const replay = { version: 1, steps: [{ label: { name: 'lbl_score', text: 'private-assertion' } }] };
    const report = { schema: 'forge/diagnostic/v1', snapshot, replay, extra: 'private-note' };
    await writeFile(join(root, 'report.json'), JSON.stringify(report));
    const result = await runForgeCli(['inspect', '--file', 'report.json'], root);
    assert.deepEqual(result.diagnostics, []);
    const data = result.summary as any;
    assert.equal(data.connection, 'file');
    assert.equal(data.recordedSteps, 1);
    assert.equal(data.diagnostics.faults[0].line, 83);
    assert.equal(data.diagnostics.issues[0].code, 'RUNTIME_ERROR');
    assert.doesNotMatch(JSON.stringify(data), /private-|message/);
    await assert.rejects(inspectPreview(root, { file: 'report.json', url: 'http://localhost' }), /either/);
    await assert.rejects(inspectPreview(root, { file: 'forge.config.json' }), /Expected a Forge/);
});

it('opens the built-in preview panel and remembers the standalone setting on browser reload', async () => {
    const scripts: string[] = [];
    await installPanel({
        send: async (_method: string, params: { source: string }) => scripts.push(params.source),
        readPreview: async (expr: string) => {
            scripts.push(expr);
            return true;
        },
    });
    assert.equal(scripts.length, 3);
    for (const script of scripts) new Script(script);
});
