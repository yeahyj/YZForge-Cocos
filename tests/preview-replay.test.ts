import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { validateScenario, resourceCounts, runPreview } from '../tools/forge/preview-replay.mjs';
import { localUrl } from '../tools/forge/preview-client.mjs';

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
    for (const step of [
        { click: 'x', frames: 3 },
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
