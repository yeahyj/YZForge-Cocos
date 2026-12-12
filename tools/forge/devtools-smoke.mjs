import { readForgeProjectConfig } from './project-files.mjs';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { installPanel } from './devtools.mjs';
import { until, withPreview } from './preview-client.mjs';
import { runPreview, validateScenario } from './preview-replay.mjs';

const {
    preview: { openButton, home },
} = await readForgeProjectConfig(process.cwd());
const recorded = await withPreview({}, async (client) => {
    const { evaluate, send } = client;
    await installPanel(client);
    const panel = "document.querySelector('#forge-tools').shadowRoot";
    const press = (selector) => evaluate(panel + '.querySelector(' + JSON.stringify(selector) + ').click()');
    await until(
        () => evaluate("globalThis.__FORGE_DEVTOOLS__?.snapshot()?.ui.pages.some(p=>p.state==='active')"),
        'lobby',
    );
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
    await click('btn_close');
    await until(() => evaluate('!globalThis.__FORGE_DEVTOOLS__.snapshot().ui.popups.length'), 'dismissal');
    await press('#open');
    await press('#record');
    const scenario = JSON.parse(await evaluate(panel + ".querySelector('pre').textContent"));
    assert.deepEqual(
        validateScenario(scenario).filter((s) => s.click),
        [{ click: openButton }, { click: 'btn_close' }],
    );
    await press('nav button:first-child');
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile('temp/forge-devtools.png', Buffer.from(data, 'base64'));
    return scenario;
});
await writeFile('temp/forge-recording.json', JSON.stringify(recorded));
const result = await runPreview(process.cwd(), 'temp/forge-recording.json');
assert.deepEqual(result.windows, [home]);
console.log('Forge DevTools recording replayed in a second clean preview.', recorded);
