import assert from 'node:assert/strict';
import { it } from 'node:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node } from 'cc';
import { bindPreviewItem, indexControls } from '../assets/forge/runtime/preview-controls.ts';
import { Scope } from '@forge/core';
import { validateScenario, resourceCounts, runPreview, trackClick } from '../tools/forge/preview-replay.mjs';
import { localUrl, strictEvaluator } from '../tools/forge/preview-client.mjs';
import { fuzzPreview, minimize, planFuzz } from '../tools/forge/preview-fuzz.mjs';

it('binds a recycled item to its nearest active window and forgets it on disposal', (t) => {
    const owner = new Scope('controls');
    const monitor = { controlName: (name: string) => name, safeId: () => true };
    t.after(() => owner.dispose());
    const page = { name: 'page', parent: null } as unknown as Node;
    const modal = { name: 'popup', parent: page } as unknown as Node;
    const item = { name: 'card', parent: modal } as unknown as Node;
    const button = { name: 'btn_buy', parent: item } as unknown as Node;
    const mount = { instance: 1, view: 'ui.page', node: page, interactive: true };
    const popup = { ...mount, instance: 2, node: modal, view: 'ui.shop', interactive: false };
    const lookup = indexControls({ inspectMounts: () => [mount, popup] }, monitor);
    assert.equal(lookup.matches(button, 'btn_buy'), false);
    popup.interactive = true;
    const old = owner.child('old'),
        current = owner.child('current');
    bindPreviewItem(item, 'legacy', old);
    bindPreviewItem(item, 1002, current);
    old.dispose();
    const address = { view: 'ui.shop', control: 'btn_buy', item: '1002' };
    assert.deepEqual(lookup.describe(button), address);
    const captured = lookup.capture(button)!;
    assert.equal(captured.instance, 2);
    assert.deepEqual(captured.address, address);
    assert.equal(captured.isCurrent(), true);
    popup.instance++;
    assert.equal(captured.isCurrent(), false);
    popup.instance--;
    popup.interactive = false;
    assert.equal(captured.isCurrent(), false);
    popup.interactive = true;
    assert.ok(lookup.matches(button, address));
    assert.ok(!lookup.matches(button, { ...address, item: '1001' }));
    current.dispose();
    assert.equal(captured.isCurrent(), false);
    assert.deepEqual(lookup.describe(button), { view: 'ui.shop', control: 'btn_buy' });
});

it('rejects a recycled button before CLICK and accepts a rebind by the click handler itself', (t) => {
    const owner = new Scope('controls');
    t.after(() => owner.dispose());
    const root = { name: 'popup', parent: null } as unknown as Node;
    const card = { name: 'row', parent: root } as unknown as Node;
    const node = Object.assign(new EventEmitter(), { name: 'btn_buy', parent: card, isValid: true });
    const button = { node, enabledInHierarchy: true, interactable: true };
    const ui = { inspectMounts: () => [{ node: root, instance: 1, view: 'ui.shop', interactive: true }] };
    const monitor = { controlName: (name: string) => name, safeId: () => true };
    const context = {
        cc: {
            director: { getScene: () => ({ getComponentsInChildren: () => [button] }) },
            Button: { EventType: { CLICK: 'click' } },
            Node: { EventType: { TOUCH_END: 'end' } },
        },
        __FORGE_DEVTOOLS__: { controls: () => indexControls(ui, monitor) },
    };
    const start = runInNewContext('(' + trackClick.toString() + ')', context);
    for (const before of [true, false]) {
        bindPreviewItem(card, 1001, owner);
        const rebind = () => bindPreviewItem(card, 9001, owner);
        if (!before) node.once('click', rebind);
        start({ view: 'ui.shop', control: 'btn_buy', item: '1001' });
        const probe = runInNewContext('__forgeClick', context);
        if (before) rebind();
        const touch = { propagationStopped: false };
        node.emit('end', touch);
        if (!touch.propagationStopped) node.emit('click');
        assert.equal(probe.hit, !before);
        assert.equal(probe.changed, before);
        assert.equal(touch.propagationStopped, before);
        probe.clear();
        assert.deepEqual(node.eventNames(), []);
    }
});

it('reproduces the exact action order and frame gaps from a seed without launching a preview', async () => {
    const recipe = {
        actions: [
            { name: 'wait', steps: [{ frames: 3 }] },
            { name: 'back', steps: [{ lifecycle: 'back' }] },
        ],
    };
    const first = planFuzz(recipe, 42, 8);
    assert.deepEqual(first.full, planFuzz(recipe, 42, 8).full);
    assert.notDeepEqual(first.full, planFuzz(recipe, 7, 8).full);
    assert.equal(first.steps, 16);
    assert.throws(() => planFuzz(recipe, -1, 1));
    assert.throws(() => planFuzz(recipe, 0, 51));
    assert.throws(() => planFuzz({ actions: [...recipe.actions, recipe.actions[0]] }, 1, 2));
    assert.throws(() => planFuzz({ actions: [{ name: 'bad', steps: [{ script: 'unknown' }] }] }, 1, 2));
    const plan = await fuzzPreview(
        process.cwd(),
        { preview: { home: 'demo.page', openButton: 'btn_open' } },
        { seed: 0, rounds: 2, 'dry-run': true },
    );
    assert.ok('dryRun' in plan && plan.dryRun);
    assert.equal(plan.actions.length, 2);
    assert.equal(validateScenario(plan.scenario).length, plan.steps);
});

it('shrinks only reproducible action groups and respects the retry budget', async () => {
    const groups = [1, 2, 3, 4, 5];
    const { best } = await minimize(
        groups,
        async (candidate: number[]) => candidate.includes(2) && candidate.includes(4),
    );
    assert.deepEqual(best, [2, 4]);
    assert.deepEqual(await minimize(groups, async () => false, 2), { best: groups, attempts: 2 });
    assert.deepEqual((await minimize(groups, async () => true)).best, []);
});

it('keeps the local URL in reduced fuzz reproductions and their saved metadata', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-fuzz-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = { preview: { home: 'demo.page', openButton: 'btn_open' } };
    const flags = { seed: 42, rounds: 2 };
    await assert.rejects(
        fuzzPreview(root, project, { ...flags, url: 'https://example.test', 'dry-run': true }),
        /localhost/,
    );
    const url = 'http://127.0.0.1:8799/game/?level=5&mode=demo#test';
    const targets: string[] = [];
    const result = await fuzzPreview(root, project, { ...flags, url }, async (_root, _file, options) => {
        assert.ok(options && 'url' in options && typeof options.url === 'string');
        targets.push(options.url);
        throw Object.assign(Error('fixture failure'), { failure: 'button' });
    });
    assert.ok('reproduce' in result);
    assert.ok(targets.length > 1 && targets.every((target) => target === url));
    assert.match(result.replay, /reduced\.json$/);
    assert.equal(result.reproduce, 'npm run forge -- replay ' + result.replay + " --url '" + url + "'");
    const saved = JSON.parse(await readFile(join(root, result.replay, '..', 'run.json'), 'utf8'));
    assert.equal(saved.reproduce, result.reproduce);
    assert.deepEqual(saved.argv, ['replay', result.replay, '--url', url]);
});

it('rejects a console failure arriving during the last awaited evaluation', async () => {
    const errors: string[] = [];
    const evaluate = strictEvaluator(async () => {
        await Promise.resolve();
        errors.push('during sampling');
        return 42;
    }, errors);
    await assert.rejects(evaluate('profile()'), /during sampling/);
    await assert.rejects(evaluate('true'), /during sampling/);
    assert.equal(errors.length, 1);
});

it('keeps previews local and screenshot artifacts out of project assets', async () => {
    for (const address of [
        'file:///tmp/x',
        'http://example.test',
        'https://localhost.example.test',
        'https://user@127.0.0.1',
    ])
        assert.throws(() => localUrl(address));
    assert.equal(localUrl('http://localhost:7457'), 'http://localhost:7457/');
    assert.equal(localUrl('http://[::1]:7457'), 'http://[::1]:7457/');
    await assert.rejects(runPreview(process.cwd(), undefined, { screenshots: 'temp/../assets/res' }), /inside temp/);
});

it('limits replay operations and rejects ambiguous input before launching the browser', async () => {
    for (const file of await readdir('tests/scenarios'))
        if (file.endsWith('.json')) {
            const scenario = JSON.parse(await readFile('tests/scenarios/' + file, 'utf8'));
            assert.ok(validateScenario(scenario).length > 0);
        }
    const steps = validateScenario({
        version: 1,
        steps: [
            { checkpoint: 'warm' },
            { repeat: 3, steps: [{ click: 'btn_open' }, { click: 'btn_close' }, { balanced: 'warm' }] },
        ],
    });
    assert.equal(steps.length, 10);
    assert.equal(steps.filter((v: { balanced?: string }) => v.balanced).length, 3);
    const exact = { view: 'ui.shop', control: 'btn_buy', item: 'sku-3' };
    const addressed = [{ button: exact }, { click: exact }];
    assert.deepEqual(validateScenario({ version: 1, steps: addressed }), addressed);
    for (const step of [
        { click: 'x', frames: 3 },
        { click: { control: 'btn_buy' } },
        { button: { view: 'ui.shop', control: 'btn_buy', item: [] } },
        { click: { ...exact, script: 'invalid' } },
        { js: 'throw 1' },
        { screenshot: '../x' },
        { frames: 0 },
        { balanced: 'nowhere' },
        { repeat: 101, steps: [{ frames: 1 }] },
        { repeat: 1, steps: [{ repeat: 1, steps: [{ click: 'x' }] }] },
    ]) {
        assert.throws(() => validateScenario({ version: 1, steps: [step] }));
    }
    assert.throws(() => validateScenario({ version: 1, steps: Array(1001).fill({ click: 'a' }) }), /1000/);
    assert.throws(() => validateScenario({ version: 2, steps: [{ view: 'demo.page' }] }));
});

it('counts nested cleanups but only root task counters because in-flight work propagates', () => {
    const leaf = { children: [], cleanupCount: 3, inFlightCount: 2 };
    const snapshot = {
        scopes: [{ ...leaf, children: [leaf] }, leaf],
        assets: { activeLeaseCount: 4, inFlightCount: 1 },
        ui: { pooledViews: ['demo'], queuedPopups: 0, pages: [{}], popups: [], overlays: [] },
    };
    assert.deepEqual(resourceCounts(snapshot), {
        scopes: 3,
        cleanups: 9,
        leases: 4,
        loading: 1,
        tasks: 4,
        pools: 1,
        queued: 0,
        windows: 1,
    });
});
