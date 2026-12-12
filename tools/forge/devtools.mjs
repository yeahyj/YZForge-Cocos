import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withPreview, until } from './preview-client.mjs';

// The overlay lives in the tools directory, outside the game bundles.
function mountPanel() {
    const { document, cc, URL, Blob } = globalThis;
    const id = 'forge-tools';
    if (document.getElementById(id)) return;
    const host = document.createElement('div');
    host.id = id;
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
    :host{all:initial;color-scheme:dark;font:13px/1.55 system-ui,sans-serif;position:fixed;top:46px;right:16px;z-index:2147483647;color:#eef5fc}
    *{box-sizing:border-box}
    section{background:#101925f7;border:1px solid #364555;border-radius:14px;width:min(386px,92vw);box-shadow:0 20px 64px #02070e66;overflow:hidden}
    header,nav,footer,.stats{display:flex;align-items:center;gap:6px;padding:12px 15px}
    header{background:#172334}
    header strong{letter-spacing:2.5px;font-size:14px;margin-right:auto}
    i{height:7px;width:7px;border-radius:50%;background:#50e0ae;box-shadow:0 0 10px #50e0ae88;margin-right:4px}
    b{color:#64dfc4;font:600 19px ui-monospace,monospace}
    small{display:block;color:#a5b4c8;font-size:11px}
    .stats{justify-content:space-between;padding-bottom:6px}
    button{font:inherit;font-size:12px;cursor:pointer;background:transparent;border:1px solid #405069;border-radius:6px;color:#d7e3ee;padding:5px 9px}
    button:hover,button[aria-pressed=true]{color:#8df3da;border-color:#59d1bd;background:#18433f}
    nav{padding-top:8px;border-bottom:1px solid #2b394a;gap:2px;justify-content:space-between}
    nav button{border-color:transparent;padding:4px 6px}
    canvas{display:block;margin:0 16px;width:calc(100% - 32px);height:46px;background:#0d1622;border-radius:4px}
    pre{margin:0;white-space:pre-wrap;overflow:auto;height:min(316px,calc(100vh - 355px));min-height:65px;overflow-wrap:anywhere;padding:14px 16px;font:12px/1.65 ui-monospace,Consolas,monospace;color:#d5e5f6}
    footer{border-top:1px solid #2b394a}
    footer small{margin-left:auto}
    #record[aria-pressed=true]{color:#ffbaa3;border-color:#ee8466;background:#472a27}
    #open{background:#172334}
    [hidden]{display:none}
    </style>
    <button id="open" hidden>Forge · F8</button>
    <section>
    <header><i></i><strong>FORGE</strong><button id="pause">暂停采样</button><button id="hide">收起 F8</button></header>
    <div class="stats"><div><b></b><small>FPS</small></div><div><b></b><small>帧间隔 P95</small></div><div><b></b><small>作用域</small></div><div><b></b><small>资源租约</small></div></div>
    <canvas width="720" height="96"></canvas>
    <nav></nav><pre></pre>
    <footer><button id="record">开始录制</button><button id="save">导出回放</button><button id="snapshot">保存快照</button><small>0 步</small></footer>
    </section>`;
    const get = (s) => root.querySelector(s);
    const stats = root.querySelectorAll('b');
    const chart = get('canvas').getContext('2d');
    const steps = [];
    const text = get('pre');
    let sample,
        active = '窗口',
        paused = false,
        recording = false,
        scene;
    const views = (s) => [s.ui.scene, ...s.ui.pages, ...s.ui.popups, ...s.ui.overlays].filter(Boolean);
    const top = (s) =>
        views(s)
            .filter((w) => w.state === 'active' && !w.inputLocked)
            .at(-1)?.viewId;
    function record(step) {
        if (steps.length >= 1000) return;
        steps.push(step);
        get('footer small').textContent = steps.length + ' 步';
    }
    function onTouch(event) {
        if (!recording) return;
        let node = event.target;
        while (node) {
            const button = node.getComponent(cc.Button);
            if (button?.enabledInHierarchy && button.interactable) {
                const current = globalThis.__FORGE_DEVTOOLS__?.snapshot();
                if (!current) return;
                const view = top(current);
                const target = node,
                    name = node.name;
                const eventName = cc.Button.EventType.CLICK;
                const clicked = () => {
                    if (view && steps.at(-1)?.view !== view) record({ view });
                    record({ click: name });
                };
                target.once(eventName, clicked);
                queueMicrotask(() => {
                    if (target.isValid) target.off(eventName, clicked);
                });
                break;
            }
            node = node.parent;
        }
    }
    const tabs = {
        窗口: (s) =>
            [
                ...views(s).map((w) => w.viewId + '   ·   ' + w.state + (w.inputLocked ? '   [锁定]' : '')),
                '',
                '排队  ' + s.ui.queuedPopups,
                '缓存  ' + (s.ui.pooledViews.join(', ') || '—'),
                '',
                '公开信号和探针',
                JSON.stringify(s.probes, null, 2),
            ].join('\n'),
        作用域: (_s, lines) => lines.join('\n'),
        资源: (s) =>
            Object.entries(s.assets)
                .filter(([k]) => k !== 'timings')
                .map(([k, v]) => k.padEnd(24) + v)
                .join('\n'),
        存档: (s) => JSON.stringify({ storage: s.storage, platform: s.platform }, null, 2),
        耗时: (s) =>
            [...(s.ui.timings ?? []), ...(s.assets.timings ?? [])]
                .sort((a, b) => b.startedAtMs - a.startedAtMs)
                .slice(0, 48)
                .map(
                    (t) =>
                        t.durationMs.toFixed(1) +
                        ' ms   ' +
                        t.kind +
                        '  ' +
                        t.outcome +
                        '\n' +
                        t.key +
                        '    ' +
                        (t.cache ?? '') +
                        '\n' +
                        t.phases.map((p) => p.phase + ' ' + p.elapsedMs.toFixed(1)).join(' · '),
                )
                .join('\n\n'),
        录制: () => JSON.stringify({ version: 1, steps }, null, 2),
    };
    for (const name of Object.keys(tabs)) {
        const button = document.createElement('button');
        button.textContent = name;
        get('nav').append(button);
        button.onclick = () => {
            active = name;
            text.scrollTop = 0;
            render();
        };
    }
    function render() {
        if (!sample) return;
        const s = sample;
        const lines = [];
        function walk(scope, depth) {
            lines.push(
                '  '.repeat(depth) +
                    scope.label.split('/').at(-1) +
                    '   #' +
                    scope.id +
                    '   清理 ' +
                    scope.cleanupCount +
                    '   任务 ' +
                    scope.inFlightCount,
            );
            for (const child of scope.children) walk(child, depth + 1);
        }
        for (const item of s.scopes) walk(item, 0);
        [s.frame.fps, s.frame.p95Ms + ' ms', lines.length, s.assets.activeLeaseCount].forEach((v, i) => {
            stats[i].textContent = v;
        });
        chart.clearRect(0, 0, 720, 96);
        s.frame.samples.forEach((ms, i) => {
            const h = Math.min(96, ms * 2);
            chart.fillStyle = ms > 34 ? '#ffac76' : '#56d6bd';
            chart.fillRect(i * 4, 96 - h, 3, h);
        });
        for (const button of root.querySelectorAll('nav button'))
            button.setAttribute('aria-pressed', String(button.textContent === active));
        const output = tabs[active](s, lines);
        if (text.textContent !== output) text.textContent = output;
    }
    function download(name, data) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        link.download = name + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
    get('#save').onclick = () => {
        if (steps.length) download('forge-replay', { version: 1, steps });
    };
    get('#snapshot').onclick = () => {
        if (sample) download('forge-snapshot', sample);
    };
    get('#record').onclick = () => {
        const current = globalThis.__FORGE_DEVTOOLS__?.snapshot();
        if (!current && !recording) return;
        recording = !recording;
        if (recording) {
            steps.length = 0;
            const view = top(current);
            if (view) record({ view });
            active = '录制';
        } else if (current) {
            const view = top(current);
            if (view && steps.at(-1)?.view !== view) record({ view });
        }
        update();
        get('#record').textContent = recording ? '停止录制' : '开始录制';
        get('#record').setAttribute('aria-pressed', String(recording));
        render();
    };
    get('#pause').onclick = () => {
        paused = !paused;
        get('#pause').textContent = paused ? '恢复采样' : '暂停采样';
    };
    function toggle() {
        get('section').hidden = !get('section').hidden;
        get('#open').hidden = !get('section').hidden;
    }
    get('#hide').onclick = toggle;
    get('#open').onclick = toggle;
    const keydown = (e) => {
        if (e.key === 'F8') {
            e.preventDefault();
            toggle();
        }
    };
    globalThis.addEventListener('keydown', keydown, true);
    const event = cc.Node.EventType.TOUCH_END;
    function update() {
        const current = recording ? cc.director.getScene()?.getComponentInChildren(cc.Canvas)?.node : null;
        if (current !== scene) {
            scene?.off(event, onTouch, undefined, true);
            scene = current;
            scene?.on(event, onTouch, undefined, true);
        }
        if (paused || get('section').hidden) return;
        sample = globalThis.__FORGE_DEVTOOLS__?.snapshot();
        render();
    }
    update();
    const timer = setInterval(update, 400);
    globalThis.addEventListener(
        'pagehide',
        () => {
            clearInterval(timer);
            scene?.off(event, onTouch, undefined, true);
            globalThis.removeEventListener('keydown', keydown, true);
            host.remove();
        },
        { once: true },
    );
}

export async function installPanel({ evaluate, send }) {
    const code = '(' + mountPanel.toString() + ')()';
    await send('Page.addScriptToEvaluateOnNewDocument', {
        source:
            '{const timer=setInterval(()=>{if(globalThis.__FORGE_DEVTOOLS__){clearInterval(timer);' +
            code +
            '}},300);}',
    });
    await until(() => evaluate('!!globalThis.__FORGE_DEVTOOLS__?.snapshot()?.frame.frames'), 'Forge preview');
    await evaluate(code);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await withPreview({ url: process.argv[2], headed: true }, async (client) => {
        await installPanel(client);
        console.log('Forge DevTools 已连接。F8 展开或收起面板，关闭本次预览窗口即可退出。');
        await client.exited;
    });
}
