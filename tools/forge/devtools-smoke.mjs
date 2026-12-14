import { readForgeProjectConfig } from './project-files.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPanel } from './devtools.mjs';
import { withInspector, inspectPreview } from './inspect.mjs';
import { until, withPreview } from './preview-client.mjs';
import { runPreview, validateScenario } from './preview-replay.mjs';

const {
    preview: { openButton, home },
} = await readForgeProjectConfig(process.cwd());
const recorded = await withPreview({}, async (client) => {
    const { evaluate, send } = client;
    const panel = "document.querySelector('#forge-tools').shadowRoot";
    const press = (selector) => evaluate(panel + '.querySelector(' + JSON.stringify(selector) + ').click()');
    const text = (selector) => evaluate(panel + '.querySelector(' + JSON.stringify(selector) + ').textContent');
    await until(
        () => evaluate("globalThis.__FORGE_DEVTOOLS__?.snapshot()?.ui.pages.some(p=>p.state==='active')"),
        'lobby',
    );
    // 普通浏览器预览可直接开启。测试此路径前不安装 CLI 的自动展开脚本。
    const collapsed = () => evaluate(panel + ".querySelector('section').hidden");
    const f8 = async () => {
        for (const type of ['rawKeyDown', 'keyUp'])
            await send('Input.dispatchKeyEvent', { type, key: 'F8', code: 'F8', windowsVirtualKeyCode: 119 });
    };
    assert.equal(await collapsed(), true);
    await f8();
    assert.equal(await collapsed(), false);
    await f8();
    assert.equal(await collapsed(), true);
    const launcher = await evaluate(`(() => {
        const r = ${panel}.querySelector('#open').getBoundingClientRect();
        return {x:r.left + r.width/2,y:r.top + r.height/2};
    })()`);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [launcher] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await until(async () => !(await collapsed()), 'open preview panel by touch', 3000);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await press('#hide');
    await installPanel(client);
    assert.equal(await collapsed(), false);
    assert.equal(await evaluate("document.querySelectorAll('#forge-tools').length"), 1);
    await press('#compare');
    assert.match(await text('#rows'), /固定基线/);
    await press('#pause');
    assert.match(await text('#status'), /已暂停/);
    for (let i = 1; i <= 7; i++) {
        await press('nav button:nth-child(' + i + ')');
        assert.ok((await text('#rows')).length);
    }
    await press('#pause');
    await press('nav button:last-child');
    const initial = JSON.parse(await text('pre'));
    assert.equal(initial.schema, 'forge/inspect/v1');
    assert.equal(initial.ui.pages.at(-1).viewId, home);
    await press('#record');
    await press('#hide');
    assert.equal(await evaluate(panel + ".querySelector('section').hidden"), true);
    const click = async (name) => {
        const point = await evaluate(`(() => {
            const scene=cc.director.getScene(),button=scene.getComponentsInChildren(cc.Button).find(b=>b.node.name===${JSON.stringify(name)}&&b.enabledInHierarchy&&b.interactable);
            const camera=scene.getComponentInChildren(cc.Canvas).cameraComponent;
            const canvas=document.querySelector('#GameCanvas'),bounds=canvas.getBoundingClientRect();
            const p=camera.worldToScreen(button.node.worldPosition);
            return {x:bounds.left+p.x/canvas.width*bounds.width,y:bounds.bottom-p.y/canvas.height*bounds.height};
        })()`);
        for (const type of ['mousePressed', 'mouseReleased'])
            await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    };
    await click(openButton);
    await until(
        () => evaluate("globalThis.__FORGE_DEVTOOLS__.snapshot().ui.popups.some(p=>p.state==='active')"),
        'popup',
    );
    const root = await mkdtemp(join(tmpdir(), 'forge-devtools-smoke-'));
    try {
        const current = await withInspector(root, client, () => inspectPreview(root, { url: client.url }));
        assert.equal(current.connection, 'devtools');
        assert.equal(current.ui.input.focused, current.ui.popups.at(-1).instanceId);
        assert.ok(current.ui.input.locked.includes(initial.ui.pages.at(-1).instanceId));
        assert.ok(current.buttons.some(({ name }) => name === 'btn_close'));
        assert.ok(current.labels.every((label) => Object.keys(label).join() === 'name'));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
    await click('btn_close');
    await until(() => evaluate('!globalThis.__FORGE_DEVTOOLS__.snapshot().ui.popups.length'), 'dismissal');
    await press('#open');
    await press('#record');
    const scenario = JSON.parse(await text('pre'));
    assert.deepEqual(
        validateScenario(scenario).filter((s) => s.click),
        [{ click: openButton }, { click: 'btn_close' }],
    );
    await press('nav button:first-child');
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile('temp/forge-devtools.png', Buffer.from(data, 'base64'));
    await send('Runtime.evaluate', {
        expression: "for(let i=0;i<24;i++) console.error('diagnostic fixture '+i)",
    });
    await until(() => client.unexpected.length, 'fixture console errors');
    await assert.rejects(evaluate('true'), /Unexpected preview error/);
    const probe = await mkdtemp(join(tmpdir(), 'forge-inspect-errors-'));
    try {
        await withInspector(probe, client, async () => {
            for (let i = 0; i < 2; i++) assert.equal((await inspectPreview(probe)).connection, 'devtools');
        });
        assert.equal(client.unexpected.length, 16);
    } finally {
        await rm(probe, { recursive: true, force: true });
    }
    return scenario;
});
await writeFile('temp/forge-recording.json', JSON.stringify(recorded));
const result = await runPreview(process.cwd(), 'temp/forge-recording.json');
assert.deepEqual(result.windows, [home]);
console.log('Forge DevTools recording replayed in a second clean preview.', recorded);
