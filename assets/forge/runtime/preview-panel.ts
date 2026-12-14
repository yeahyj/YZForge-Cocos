import { PREVIEW } from 'cc/env';
import { Button, Canvas, director, Node, type EventTouch } from 'cc';
import type { ScopeContract } from '../contracts';
import type { PreviewMonitor } from './preview-snapshot';
import type { ControlAddress, LookupControls } from './preview-controls';
import {
    createViews,
    type PanelRow,
    type PanelBaseline,
    type PanelSnapshot,
    type RecordedStep,
} from './preview-views.ts';

/** 普通浏览器预览从右上角按钮或 F8 进入，收起后停止轮询。 */
export function mountPreviewPanel(
    owner: ScopeContract,
    monitor: PreviewMonitor,
    controls: () => LookupControls,
): () => void {
    if (
        !PREVIEW ||
        typeof document === 'undefined' ||
        !document.body?.attachShadow ||
        document.getElementById('forge-tools')
    )
        return () => {};
    const host = document.createElement('div');
    host.id = 'forge-tools';
    owner.onDispose(() => host.remove());
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
    :host{all:initial;position:fixed;right:16px;top:42px;z-index:2147483647;color:#e2ecf6;color-scheme:dark;font:13px/1.45 system-ui,"Microsoft YaHei",sans-serif;--accent:#66ebcb;--muted:#96aac1;--line:#2a3b50;--mono:ui-monospace,Consolas,monospace}
    *{box-sizing:border-box} [hidden]{display:none!important}
    section{width:min(450px,calc(100vw - 32px));max-height:calc(100dvh - 56px);display:flex;flex-direction:column;
      border:1px solid #3e5269;border-radius:13px;background:#101a28f9;box-shadow:0 18px 56px #040b1790;overflow:auto;overscroll-behavior:contain}
    header,nav,footer,.summary,.bar,.heading{display:flex;align-items:center;gap:7px}
    header,footer{padding:11px 14px;background:#172538}header{border-bottom:1px solid var(--line)}
    header strong{font-size:14px;letter-spacing:1px}header em{color:var(--accent);font:600 10px var(--mono);letter-spacing:1.2px;font-style:normal}
    i{width:7px;height:7px;background:var(--accent);border-radius:50%;margin-right:2px}
    small{display:block;color:var(--muted);font-size:11px}.push{margin-left:auto}
    button{border:1px solid #3d5169;border-radius:6px;padding:5px 8px;font:inherit;font-size:12px;cursor:pointer;background:#162437;color:#cfe1f5;white-space:nowrap}
    button:hover:enabled,button[aria-pressed=true]{background:#143a3a;color:var(--accent);border-color:#408574}
    button:disabled{opacity:.42;cursor:default}button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
    #record[aria-pressed=true]{color:#ffa889;border-color:#9f5f52;background:#41252d}
    #open{box-shadow:0 4px 12px #0004;color:var(--accent);padding:7px 10px;background:#101e30f2;font-weight:600;touch-action:manipulation} #open[aria-pressed=true]{color:#ffa889}
    .summary{justify-content:space-between;padding:12px 16px 7px}
    .summary b{font:600 20px var(--mono);color:var(--accent)}
    canvas{display:block;margin:0 14px;width:calc(100% - 28px);height:49px;background:#091422;border-radius:6px}
    .bar{margin:6px 14px 9px}.bar button{font-size:11px;padding:3px 7px}
    nav{border-block:1px solid var(--line);padding:6px 10px;display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:2px}
    nav button{border-color:transparent;background:transparent;padding:4px 6px}
    main{height:min(354px,calc(100dvh - 350px));min-height:110px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
    .row{padding:9px 14px;border-bottom:1px solid #223248;overflow-wrap:anywhere}
    .row:last-child{border:0}.heading{justify-content:space-between;align-items:flex-start}
    .heading span:first-child{min-width:5em}.heading span:last-child{min-width:4em;font:600 12px/1.55 var(--mono);text-align:right;color:#aacbf0}
    .row small{margin-top:3px;white-space:pre-wrap;font-family:var(--mono);line-height:1.55}
    .row.warn span:last-child{color:#ffb582}.row.good span:last-child{color:var(--accent)}
    pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;padding:12px 14px;font:12px/1.55 var(--mono)}
    #warning{width:100%;color:#ffba86}footer{border-top:1px solid var(--line);flex-wrap:wrap;gap:5px}
    @media(max-width:460px){nav button{padding-inline:1px}.summary b{font-size:16px}}
    @media(max-width:350px){header em{display:none}.summary{padding-inline:10px}.summary b{font-size:14px}}
    @media(max-height:520px){:host{top:8px}section{max-height:calc(100dvh - 16px)}canvas,.summary{display:none}}
    </style>
    <button id="open" aria-label="打开 Forge 调试面板，快捷键 F8">Forge · F8</button>
    <section hidden aria-label="Forge DevTools">
      <header><i></i><strong>FORGE</strong><em>DEVTOOLS</em><button class="push" id="pause">暂停采样</button><button id="hide">收起 F8</button></header>
      <div class="summary"><div><small>FPS</small><b></b></div><div><small>帧间隔 P95</small><b></b></div><div><small>作用域</small><b></b></div><div><small>资源租约</small><b></b></div></div>
      <canvas width="810" height="98" aria-label="最近 180 帧，虚线为 16.7 和 33.3 毫秒"></canvas>
      <div class="bar"><small id="status"></small><button class="push" id="compare">固定基线</button></div>
      <nav aria-label="调试视图"></nav>
      <main><div id="rows"></div><pre hidden></pre></main>
      <footer><small id="warning" role="alert" hidden></small><button id="record">开始录制</button><button id="save" disabled>导出回放</button><button id="snapshot">保存快照</button><button id="bundle">导出诊断包</button><small class="push" id="steps">0 步</small></footer>
    </section>`;
    const get = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
    const stats = root.querySelectorAll('b');
    get('#snapshot').title = get('#bundle').title = '即使已暂停采样，也会导出点击时的状态';
    const chart = get<HTMLCanvasElement>('canvas').getContext('2d');
    const steps: RecordedStep[] = [];
    const list = get('#rows');
    const text = get('pre');
    let sample: PanelSnapshot | undefined,
        baseline: PanelBaseline | undefined,
        active = '总览',
        paused = false,
        recording = false,
        scene: Node | null = null,
        lastRows: string | undefined;
    const { tabs, top, row } = createViews(steps, () => baseline);
    function select(tab: string) {
        active = tab;
        get('main').scrollTop = 0;
        root.querySelectorAll('nav button').forEach((button) =>
            button.setAttribute('aria-pressed', String(button.textContent === active)),
        );
        render();
    }
    for (const name of Object.keys(tabs)) {
        const button = document.createElement('button');
        button.textContent = name;
        button.onclick = () => select(name);
        get('nav').append(button);
    }
    function display(rows: PanelRow[] | string) {
        text.hidden = Array.isArray(rows);
        list.hidden = !text.hidden;
        if (typeof rows === 'string') {
            if (text.textContent !== rows) text.textContent = rows;
            return;
        }
        const next = JSON.stringify(rows);
        if (next === lastRows) return;
        lastRows = next;
        const fragment = document.createDocumentFragment();
        for (const [label, value, description, tone] of rows) {
            const item = document.createElement('div');
            item.className = 'row ' + tone;
            const heading = document.createElement('div');
            heading.className = 'heading';
            for (const content of [label, value]) {
                const span = document.createElement('span');
                span.textContent = String(content);
                heading.append(span);
            }
            item.append(heading);
            if (description) {
                const details = document.createElement('small');
                details.textContent = String(description);
                item.append(details);
            }
            fragment.append(item);
        }
        list.replaceChildren(fragment);
    }
    function render() {
        const s = sample;
        get<HTMLButtonElement>('#snapshot').disabled = get<HTMLButtonElement>('#compare').disabled = !s;
        get('i').style.background = !s ? '#ff8b7f' : paused ? '#ffbf80' : '';
        get('#status').textContent = !s
            ? '等待预览连接'
            : (paused ? '已暂停' : '实时') +
              '  ·  ' +
              (s.app.uptimeMs / 1000).toFixed(1) +
              ' s  ·  ' +
              s.frame.samples.length +
              ' 帧';
        const values = s
            ? [s.frame.fps, s.frame.p95Ms + ' ms', s.counts.scopes, s.counts.leases]
            : ['—', '—', '—', '—'];
        values.forEach((v, i) => {
            stats[i].textContent = String(v);
        });
        chart?.clearRect(0, 0, 810, 98);
        if (!s) return display([row('预览未连接', '等待中')]);
        if (chart) {
            s.frame.samples.forEach((ms, i) => {
                const h = Math.min(98, ms * 2);
                chart.fillStyle = ms > 33.4 ? '#ffb582' : '#54cdb5';
                chart.fillRect(i * 4.5, 98 - h, 3.5, h);
            });
            chart.fillStyle = '#c2dcff88';
            for (const y of [31, 64]) for (let x = 0; x < 810; x += 10) chart.fillRect(x, y, 5, 1);
        }
        display(tabs[active](s));
    }

    const section = get('section');
    const launch = get('#open');
    const recordButton = get('#record');
    const warning = get('#warning');
    const event = Node.EventType.TOUCH_END;
    let timer: ReturnType<typeof setInterval> | undefined;

    function syncRecorder() {
        recordButton.textContent = recording ? '停止录制' : '开始录制';
        recordButton.setAttribute('aria-pressed', String(recording));
        launch.textContent = recording ? '录制中 · F8' : 'Forge · F8';
        launch.setAttribute('aria-pressed', String(recording));
        get('#steps').textContent = steps.length + ' 步';
        get<HTMLButtonElement>('#save').disabled = !steps.length || !warning.hidden;
    }

    function blockRecording(message: string) {
        recording = false;
        warning.textContent = message;
        warning.hidden = false;
        section.hidden = false;
        launch.hidden = true;
        syncRecorder();
        refresh();
    }

    function record(view?: string, click?: ControlAddress) {
        const last = steps[steps.length - 1];
        if (view?.startsWith('#')) {
            blockRecording('视图标识已脱敏。请使用不含账号信息的固定标识后重新录制。');
            return;
        }
        if (view && (!last || !('view' in last) || last.view !== view)) steps.push({ view });
        if (click) steps.push({ click });
        if (steps.length > 1000) {
            steps.length = 1000;
            blockRecording('超过 1000 步，请拆分为较短的录制。');
            return;
        }
        syncRecorder();
    }

    function onTouch(touch: EventTouch) {
        if (!recording) return;
        let node: Node | null = touch.target;
        while (node) {
            const button = node.getComponent(Button);
            if (button?.enabledInHierarchy && button.interactable) {
                const target = node;
                const lookup = controls();
                const captured = lookup.capture(target);
                const address = captured?.address;
                // CLICK 会关闭窗口或立即复用列表项，必须在业务回调之前解析。
                const hits =
                    address &&
                    scene
                        ?.getComponentsInChildren(Button)
                        .filter((b) => b.enabledInHierarchy && b.interactable && lookup.matches(b.node, address))
                        .length;
                const clicked = () => {
                    if (!recording) return;
                    if (!captured || !address?.control.startsWith('btn_')) {
                        blockRecording('按钮没有可录制的固定 btn_ 名称，或名称已脱敏。请调整后重新录制。');
                        return;
                    }
                    if (hits !== 1)
                        return blockRecording('同一视图内有重名按钮，请用 bindPreviewItem 登记列表项键后重新录制。');
                    monitor.diagnostics.input(address, captured.instance);
                    record(address.view, address);
                };
                target.once(Button.EventType.CLICK, clicked);
                void Promise.resolve().then(() => {
                    if (target.isValid) target.off(Button.EventType.CLICK, clicked);
                });
                return;
            }
            node = node.parent;
        }
    }
    function download(name: string, data: unknown) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        link.download = name + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
    function replay() {
        if (!steps.length || !warning.hidden) return;
        if (
            steps.some((s) =>
                'view' in s
                    ? !monitor.safeId(s.view)
                    : !monitor.safeId(s.click.view) ||
                      !monitor.controlName(s.click.control) ||
                      (s.click.item !== undefined && !monitor.safeId(s.click.item)),
            )
        ) {
            steps.length = 0;
            blockRecording('录制中包含已脱敏的名称。请重新录制。');
            return;
        }
        return { version: 1, steps };
    }
    get('#save').onclick = () => {
        const scenario = replay();
        if (scenario) download('forge-replay', scenario);
    };
    get('#bundle').onclick = () =>
        download('forge-diagnostic', {
            schema: 'forge/diagnostic/v1',
            createdAt: new Date().toISOString(),
            snapshot: monitor.snapshot(),
            replay: replay(),
        });
    get('#snapshot').onclick = () => {
        if (sample) download('forge-snapshot', monitor.snapshot());
    };
    get('#compare').onclick = () => {
        if (!sample) return;
        baseline = baseline ? undefined : { atMs: sample.app.uptimeMs, counts: sample.counts };
        get('#compare').textContent = baseline ? '清除基线' : '固定基线';
        get('#compare').setAttribute('aria-pressed', String(!!baseline));
        select('总览');
    };

    recordButton.onclick = () => {
        const view = top(monitor.snapshot());
        recording = !recording;
        if (recording) {
            steps.length = 0;
            warning.hidden = true;
            select('录制');
        }
        record(view);
        refresh();
        render();
    };
    get('#pause').onclick = () => {
        paused = !paused;
        get('#pause').textContent = paused ? '恢复采样' : '暂停采样';
        refresh();
        if (paused) render();
    };

    function update() {
        const current = recording ? (director.getScene()?.getComponentInChildren(Canvas)?.node ?? null) : null;
        if (current !== scene) {
            scene?.off(event, onTouch, undefined, true);
            scene = current;
            scene?.on(event, onTouch, undefined, true);
        }
        if (paused || section.hidden) return;
        sample = monitor.snapshot();
        render();
    }

    function refresh() {
        update();
        if (recording || (!section.hidden && !paused)) {
            timer ??= setInterval(update, 400);
        } else if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
        }
    }

    function show(visible: boolean) {
        if (owner.disposed) return;
        section.hidden = !visible;
        launch.hidden = visible;
        refresh();
    }
    const keydown = (e: KeyboardEvent) => {
        if (e.key !== 'F8' || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        show(section.hidden);
    };
    get('#hide').onclick = () => show(false);
    launch.onclick = () => show(true);
    select(active);
    document.body.append(host);
    globalThis.addEventListener('keydown', keydown, true);
    owner.onDispose(() => {
        recording = false;
        clearInterval(timer);
        scene?.off(event, onTouch, undefined, true);
        globalThis.removeEventListener('keydown', keydown, true);
    });
    return () => show(true);
}
