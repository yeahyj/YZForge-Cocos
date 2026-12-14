import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { until, withPreview } from './preview-client.mjs';
import { toPosixPath } from './diagnostics.mjs';
import { inspectPreview } from './inspect.mjs';

// Serialized into the isolated Creator preview. No code or expressions come from a scenario file.
function observe() {
    const { cc, document } = globalThis;
    const model = globalThis.__FORGE_DEVTOOLS__?.snapshot();
    const scene = cc?.director?.getScene();
    if (!model || !scene) return null;
    const canvas = document.querySelector('#GameCanvas');
    const camera = scene.getComponentInChildren(cc.Canvas)?.cameraComponent;
    if (!camera || !canvas?.width) return null;
    const bounds = canvas.getBoundingClientRect();
    const buttons = scene
        .getComponentsInChildren(cc.Button)
        .filter((b) => b.enabledInHierarchy && b.interactable)
        .map((b) => {
            const p = camera.worldToScreen(b.node.worldPosition);
            return {
                name: b.node.name,
                x: bounds.left + (p.x / canvas.width) * bounds.width,
                y: bounds.bottom - (p.y / canvas.height) * bounds.height,
            };
        });
    return { ...model, buttons };
}

// Keep text inside the game. The runner only needs the assertion result.
function matchesLabel({ name, text }) {
    const { cc } = globalThis;
    return cc.director
        .getScene()
        .getComponentsInChildren(cc.Label)
        .some((label) => label.enabledInHierarchy && label.node.name === name && label.string === text);
}
// CDP input dispatch alone succeeds even when a modal or another control consumed the pointer.
function trackClick(name) {
    const { cc } = globalThis;
    const buttons = cc.director
        .getScene()
        .getComponentsInChildren(cc.Button)
        .filter((button) => button.enabledInHierarchy && button.interactable && button.node.name === name);
    if (buttons.length !== 1) throw Error('Expected one interactive ' + name);
    const node = buttons[0].node;
    const event = cc.Button.EventType.CLICK;
    const hit = () => {
        globalThis.__forgeClick.hit = true;
    };
    node.once(event, hit);
    globalThis.__forgeClick = {
        hit: false,
        clear() {
            if (node.isValid) node.off(event, hit);
            delete globalThis.__forgeClick;
        },
    };
}
const snapshot = '(' + observe.toString() + ')()';

function validName(v) {
    return typeof v === 'string' && v.length > 0 && v.length <= 160;
}
const named = ['click', 'view', 'absent', 'button', 'checkpoint', 'balanced', 'screenshot'];

export function validateScenario(input) {
    if (
        input?.version !== 1 ||
        !Array.isArray(input.steps) ||
        !input.steps.length ||
        Object.keys(input).some((k) => !['version', 'steps'].includes(k))
    )
        throw Error('Expected {version:1,steps:[...]}');
    const result = [];
    const checkpoints = new Set();
    let pictures = 0;
    function append(step, canRepeat) {
        const keys = step && typeof step === 'object' ? Object.keys(step) : [];
        if (
            canRepeat &&
            keys.length === 2 &&
            keys.includes('repeat') &&
            Number.isInteger(step.repeat) &&
            step.repeat >= 1 &&
            step.repeat <= 100 &&
            Array.isArray(step.steps) &&
            step.steps.length
        ) {
            for (let i = 0; i < step.repeat; i++) for (const sub of step.steps) append(sub, false);
            return;
        }
        const key = keys[0],
            value = step?.[key];
        const valid =
            keys.length === 1 &&
            ((named.includes(key) && validName(value)) ||
                (key === 'frames' && Number.isInteger(value) && value > 0 && value <= 600) ||
                (key === 'label' &&
                    validName(value?.name) &&
                    typeof value.text === 'string' &&
                    Object.keys(value).length === 2) ||
                (key === 'signal' &&
                    validName(value?.name) &&
                    ['number', 'boolean', 'string'].includes(typeof value.equals) &&
                    Object.keys(value).length === 2));
        if (!valid) throw Error('Invalid replay step ' + (result.length + 1));
        if (key === 'balanced' && !checkpoints.has(value)) throw Error('Missing checkpoint ' + value);
        if (key === 'checkpoint') checkpoints.add(value);
        if (key === 'screenshot' && (!/^[a-z0-9_-]{1,64}$/i.test(value) || ++pictures > 32))
            throw Error('Use up to 32 simple screenshot names.');
        if (result.length >= 1000) throw Error('Replay exceeds 1000 steps.');
        result.push(step);
    }
    for (const step of input.steps) append(step, true);
    return result;
}

export function resourceCounts(state) {
    const list = state.scopes.slice();
    let cleanups = 0;
    for (const scope of list) {
        list.push(...scope.children);
        cleanups += scope.cleanupCount;
    }
    return {
        scopes: list.length,
        cleanups,
        leases: state.assets.activeLeaseCount,
        loading: state.assets.inFlightCount,
        tasks: state.scopes.reduce((total, s) => total + s.inFlightCount, 0),
        pools: state.ui.pooledViews.length,
        queued: state.ui.queuedPopups,
        windows: windows(state).length,
    };
}
function windows({ ui }) {
    return [ui.scene, ui.pendingScene, ...ui.pages, ...ui.popups, ...ui.overlays].filter(Boolean);
}
const settled = (s) => s && windows(s).every((v) => v.state === 'active' || v.state === 'suspended');
const hasWindow = (s) => s && windows(s).some((w) => w.state === 'active');
function uniqueButton(state, name) {
    const matches = state.buttons.filter((b) => b.name === name);
    if (matches.length > 1) throw Error('Ambiguous button ' + name);
    return matches[0];
}

async function screenshots(root, requested) {
    const base = resolve(root, 'temp');
    const output = resolve(root, requested ?? 'temp/forge-replay');
    const rel = relative(base, output);
    if (isAbsolute(rel) || rel.startsWith('..')) throw Error('Screenshots must be inside temp/.');
    await mkdir(base, { recursive: true });
    let dir = base;
    const realBase = await realpath(base);
    for (const part of toPosixPath(rel).split('/').filter(Boolean)) {
        dir = resolve(dir, part);
        await mkdir(dir, { recursive: true });
        const path = relative(realBase, await realpath(dir));
        if (isAbsolute(path) || path.startsWith('..')) throw Error('Screenshot path escapes temp/.');
    }
    return mkdtemp(resolve(dir, 'run-'));
}

export async function runPreview(root, file, flags = {}) {
    const steps = file
        ? validateScenario(JSON.parse((await readFile(resolve(root, file), 'utf8')).replace(/^\uFEFF/, '')))
        : [];
    let dir;
    if (flags.screenshots !== undefined) dir = await screenshots(root, flags.screenshots);
    if (!file) return inspectPreview(root, flags);
    return withPreview({ url: flags.url }, async ({ send, evaluate }) => {
        const artifacts = [],
            checks = [],
            checkpoints = new Map();
        let index = 0;
        const capture = async (name) => {
            dir ??= await screenshots(root);
            const path = resolve(
                dir,
                String(index).padStart(4, '0') + '-' + String(artifacts.length) + '-' + name + '.png',
            );
            const { data } = await send('Page.captureScreenshot', { format: 'png' });
            await writeFile(path, Buffer.from(data, 'base64'), { flag: 'wx' });
            artifacts.push(toPosixPath(relative(root, path)));
        };
        const read = () => evaluate(snapshot);
        const wait = (predicate, label, timeout = 12000) =>
            until(
                async () => {
                    const state = await read();
                    return state && predicate(state) && state;
                },
                label,
                timeout,
            );
        try {
            await wait(
                (s) => hasWindow(s) && settled(s) && s.frame.frames >= 2,
                'Creator preview with an active Forge view',
                45000,
            );
            // 自动回放需要完整的游戏画面和可点击区域，避免预览按钮挡住右上角的业务控件。
            await evaluate("document.getElementById('forge-tools')?.style.setProperty('display','none','important')");
            for (const step of steps) {
                index++;
                const [action, value] = Object.entries(step)[0];
                const label = JSON.stringify(step);
                if (action === 'view' || action === 'absent') {
                    const match =
                        'globalThis.__FORGE_DEVTOOLS__?.matchesView(' +
                        JSON.stringify(value) +
                        ',' +
                        JSON.stringify(action) +
                        ')';
                    await until(() => evaluate(match), label, 12000);
                } else if (action === 'label') {
                    const match = '(' + matchesLabel.toString() + ')(' + JSON.stringify(value) + ')';
                    await until(() => evaluate(match), 'label assertion', 12000);
                } else if (action === 'signal') {
                    const match =
                        'globalThis.__FORGE_DEVTOOLS__?.matchesSignal(' +
                        JSON.stringify(value.name) +
                        ',' +
                        JSON.stringify(value.equals) +
                        ')';
                    await until(() => evaluate(match), 'signal assertion', 12000);
                } else if (action === 'frames') {
                    const start = (await read()).frame.frames;
                    await wait((s) => s.frame.frames >= start + value, label, 45000);
                } else if (action === 'button' || action === 'click') {
                    const state = await wait((s) => settled(s) && uniqueButton(s, value), label);
                    if (action === 'button') continue;
                    const { x, y } = uniqueButton(state, value);
                    await evaluate('(' + trackClick.toString() + ')(' + JSON.stringify(value) + ')');
                    try {
                        for (const type of ['mousePressed', 'mouseReleased'])
                            await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
                        await until(() => evaluate('globalThis.__forgeClick?.hit'), 'Button CLICK on ' + value, 2000);
                    } finally {
                        await evaluate('globalThis.__forgeClick?.clear()').catch(() => {});
                    }
                } else if (action === 'screenshot') await capture(value);
                else if (action === 'checkpoint' || action === 'balanced') {
                    const state = await wait(
                        (s) => settled(s) && !s.assets.inFlightCount && !s.scopes.some((scope) => scope.inFlightCount),
                        label,
                    );
                    const counts = resourceCounts(state);
                    checks.push({ step: index, action, name: value, counts });
                    if (action === 'checkpoint') checkpoints.set(value, counts);
                    else {
                        const before = checkpoints.get(value);
                        const differences = Object.keys(counts).filter((k) => counts[k] !== before[k]);
                        if (differences.length)
                            throw Error(differences.map((k) => k + ' ' + before[k] + ' -> ' + counts[k]).join(', '));
                    }
                }
            }
            const last = await wait(settled, 'last frame');
            if (flags.screenshots) await capture('final');
            return {
                file,
                steps: index,
                checks,
                artifacts,
                windows: windows(last).map((w) => w.viewId),
                probes: last.probes,
                resources: resourceCounts(last),
            };
        } catch (error) {
            if (file) await capture('failure').catch(() => {});
            throw Object.assign(
                Error(
                    (file ? 'Step ' + index + ' ' + JSON.stringify(steps[index - 1] ?? 'boot') + ' — ' : '') +
                        error.message,
                ),
                { artifacts },
            );
        }
    });
}
