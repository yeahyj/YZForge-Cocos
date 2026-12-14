import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { compareMetrics, numberOption, readReport, saveReport } from './performance.mjs';

const mib = 1024 * 1024;
const counters = ['scopeCount', 'cleanupCount', 'scopeTasks', 'activeLeases', 'inFlight'];
const bytes = ['residentBytes', 'lruBytes', 'peakBytes'];
const comparable = ['platform', 'tier', 'deviceClass', 'scenario'];

function validate(input) {
    assert.equal(input?.schema, 'forge/device/v2', 'Unsupported device report schema');
    assert(['wechat', 'douyin', 'ios', 'android', 'web'].includes(input.platform), 'Unsupported host');
    assert(['low', 'medium', 'high'].includes(input.tier), 'Expected a device tier');
    for (const key of ['deviceClass', 'scenario', 'build']) {
        assert(
            typeof input[key] === 'string' && input[key].trim() && input[key].length <= 128,
            'Missing or invalid ' + key,
        );
    }
    assert(Number.isSafeInteger(input.frames) && input.frames > 0, 'Invalid frame count');
    let previous = 0;
    for (const metric of ['p50Ms', 'p95Ms', 'p99Ms', 'maxMs']) {
        const n = input[metric];
        assert(Number.isFinite(n) && n > 0 && n >= previous, 'Invalid frame statistic ' + metric);
        previous = n;
    }
    assert(
        Array.isArray(input.checkpoints) && input.checkpoints.length >= 3 && input.checkpoints.length <= 4096,
        'Expected 3..4096 checkpoints',
    );
    let frame = -1,
        peak = 0;
    const withMemory = input.checkpoints[0]?.processBytes !== undefined;
    for (const checkpoint of input.checkpoints) {
        assert(
            Number.isSafeInteger(checkpoint?.frame) && checkpoint.frame > frame && checkpoint.frame <= input.frames,
            'Checkpoints must refer to successive frames',
        );
        frame = checkpoint.frame;
        for (const key of counters)
            assert(Number.isSafeInteger(checkpoint[key]) && checkpoint[key] >= 0, 'Invalid ' + key);
        assert(checkpoint.scopeCount >= 1, 'Expected a root scope');
        for (const key of bytes) assert(Number.isFinite(checkpoint[key]) && checkpoint[key] >= 0, 'Invalid ' + key);
        assert(
            checkpoint.peakBytes >= peak &&
                checkpoint.peakBytes >= checkpoint.residentBytes &&
                checkpoint.residentBytes >= checkpoint.lruBytes,
            'Inconsistent asset memory',
        );
        peak = checkpoint.peakBytes;
        assert(withMemory === (checkpoint.processBytes !== undefined), 'Incomplete process memory sample');
        if (withMemory)
            assert(
                Number.isSafeInteger(checkpoint.processBytes) && checkpoint.processBytes > 0,
                'Invalid process memory',
            );
    }
    assert(Number.isFinite(input.peakAssetBytes) && input.peakAssetBytes >= peak, 'Invalid sampling peak');
}

function summarize(report) {
    const first = report.checkpoints[0],
        last = report.checkpoints.at(-1);
    /** @type {Record<string, { net: number, increasingSteps: number }>} */
    const growth = {};
    for (const key of [...counters, ...bytes, 'processBytes']) {
        if (first[key] === undefined) continue;
        let increasingSteps = 0;
        for (let i = 1; i < report.checkpoints.length; i++) {
            if (report.checkpoints[i][key] > report.checkpoints[i - 1][key]) increasingSteps++;
        }
        growth[key] = { net: last[key] - first[key], increasingSteps };
    }
    return {
        platform: report.platform,
        deviceClass: report.deviceClass,
        tier: report.tier,
        scenario: report.scenario,
        build: report.build,
        frames: report.frames,
        checkpoints: report.checkpoints.length,
        frameMs: { p50: report.p50Ms, p95: report.p95Ms, p99: report.p99Ms, max: report.maxMs },
        peakAssetBytes: report.peakAssetBytes,
        peakProcessBytes:
            first.processBytes === undefined
                ? undefined
                : Math.max(...report.checkpoints.map((point) => point.processBytes)),
        growth,
    };
}

/** 仅对采集端提供的报告做离线验收，不为缺失设备生成样本。
 * @param {unknown} [baseline]
 */
export function evaluateDevice(input, options = {}, baseline = undefined) {
    validate(input);
    const summary = summarize(input);
    const diagnostics = [];
    const check = (metric, current, limit) => {
        if (current > limit) diagnostics.push({ metric, current, limit });
    };
    const minFrames = numberOption(options, 'min-frames', 300);
    assert(Number.isSafeInteger(minFrames) && minFrames > 0, 'Invalid --min-frames');
    if (input.frames < minFrames) diagnostics.push({ metric: 'frames', current: input.frames, minimum: minFrames });
    check('p95Ms', input.p95Ms, numberOption(options, 'max-p95-ms', input.tier === 'low' ? 40 : 24));
    if (options['max-p99-ms'] !== undefined) check('p99Ms', input.p99Ms, numberOption(options, 'max-p99-ms'));
    if (options['max-frame-ms'] !== undefined) check('maxMs', input.maxMs, numberOption(options, 'max-frame-ms'));
    for (const key of ['scopeCount', 'cleanupCount', 'scopeTasks', 'activeLeases'])
        check('growth.' + key, summary.growth[key].net, 0);
    check('inFlight', Math.max(...input.checkpoints.map((point) => point.inFlight)), 0);
    if (options['max-peak-mib'] !== undefined)
        check('peakAssetBytes', summary.peakAssetBytes, numberOption(options, 'max-peak-mib') * mib);
    if (options['max-process-growth-mib'] !== undefined) {
        assert(summary.growth.processBytes, 'Process bytes unavailable');
        check(
            'growth.processBytes',
            summary.growth.processBytes.net,
            numberOption(options, 'max-process-growth-mib') * mib,
        );
    }
    if (baseline !== undefined) {
        validate(baseline);
        for (const key of comparable) assert.equal(input[key], baseline[key], 'Incompatible device baseline ' + key);
        assert(baseline.frames >= minFrames, 'Insufficient baseline frame count');
        assert.equal(baseline.checkpoints.length, input.checkpoints.length, 'Different checkpoint counts');
        const metrics = (report) => ({
            p95Ms: report.p95Ms,
            p99Ms: report.p99Ms,
            peakAssetBytes: report.peakAssetBytes,
            ...(report.checkpoints[0].processBytes !== undefined
                ? { peakProcessBytes: summarize(report).peakProcessBytes }
                : {}),
        });
        compareMetrics(
            metrics(input),
            metrics(baseline),
            numberOption(options, 'max-regression', 10),
            0,
            diagnostics,
            'device',
        );
    }
    return { ok: diagnostics.length === 0, diagnostics, summary };
}

// Runs inside the isolated Creator preview. Return only the renderer class, never the GPU model.
async function measure(mode, platform) {
    const bridge = globalThis.__FORGE_DEVTOOLS__;
    const snapshot = bridge.snapshot();
    const ui = snapshot.ui;
    const active = [ui.scene, ...ui.pages, ...ui.popups, ...ui.overlays].find(
        (item) => item && item.instanceId === ui.input.focused,
    );
    const canvas = globalThis.document.querySelector('canvas#GameCanvas');
    if (!active || !canvas) throw Error('Expected an active Forge window and a Cocos canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
    if (!renderer) throw Error('Cannot verify WebGL renderer');
    const software = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe/i.test(renderer);
    if (software !== (mode === 'software')) throw Error('Unexpected WebGL renderer for --preview ' + mode);
    const size = canvas.width + 'x' + canvas.height;
    const report = await bridge.profile('chrome-' + platform + '-' + mode, 'idle-' + active.viewId + '-' + size);
    if (size !== canvas.width + 'x' + canvas.height || bridge.snapshot().ui.input.focused !== active.instanceId)
        throw Error('Preview resolution or focused window changed during capture');
    return report;
}

export async function capturePreview(mode, client, size) {
    assert(['gpu', 'software'].includes(mode), 'Expected --preview gpu or --preview software');
    const [width, height] = String(size).split('x').map(Number);
    if (size !== undefined)
        assert(
            /^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size) && Math.max(width, height) <= 4096,
            'Expected --size WIDTHxHEIGHT up to 4096 per side',
        );
    const { withPreview, until } = client ?? (await import('./preview-client.mjs'));
    return withPreview({ gpu: mode === 'gpu' }, async ({ evaluate, send }) => {
        let firstFrame = 0;
        if (size !== undefined) {
            // Creator's preview toolbar can keep a fixed game container regardless of the browser viewport.
            await send('Emulation.setDeviceMetricsOverride', {
                width: Math.max(1280, width + 64),
                height: Math.max(900, height + 128),
                deviceScaleFactor: 1,
                mobile: false,
            });
            await until(
                () => evaluate('!!globalThis.__FORGE_DEVTOOLS__?.snapshot()?.ui.input.focused'),
                'active preview before resizing',
            );
            firstFrame = await evaluate(`(() => {
                cc.screen.windowSize=new cc.Size(${width},${height});
                return globalThis.__FORGE_DEVTOOLS__.snapshot().frame.frames;
            })()`);
        }
        await until(
            () =>
                evaluate(`(() => {
                const bridge = globalThis.__FORGE_DEVTOOLS__;
                const s = bridge?.snapshot();
                return !!bridge?.profile && !!s && s.frame.frames >= ${firstFrame + 60} && s.ui.input.focused !== null &&
                    !s.app.background && s.assets.inFlightCount === 0;
            })()`),
            'active, warmed-up Forge preview with profiling support',
        );
        if (size !== undefined)
            assert(
                await evaluate(`(() => {
            const c=document.querySelector('canvas#GameCanvas');
            return c.width===${width} && c.height===${height};
        })()`),
                'Creator did not apply the requested canvas size',
            );
        return evaluate(
            '(' + measure.toString() + ')(' + JSON.stringify(mode) + ',' + JSON.stringify(process.platform) + ')',
        );
    });
}

function readDevice(file) {
    const data = readReport(file);
    return data?.report?.schema === 'forge/device/v2' ? data.report : data;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const names = [
            'input',
            'preview',
            'size',
            'output',
            'baseline',
            'max-regression',
            'min-frames',
            'max-p95-ms',
            'max-p99-ms',
            'max-frame-ms',
            'max-peak-mib',
            'max-process-growth-mib',
        ];
        const { values } = parseArgs({ options: Object.fromEntries(names.map((key) => [key, { type: 'string' }])) });
        assert(
            (values.input === undefined) !== (values.preview === undefined),
            'Choose --input <device.json> or --preview gpu|software',
        );
        const baseline = values.baseline === undefined ? undefined : readDevice(values.baseline);
        const live = values.preview !== undefined;
        assert(live || values.size === undefined, '--size requires --preview');
        const input = live ? await capturePreview(values.preview, undefined, values.size) : readDevice(values.input);
        const acceptance = evaluateDevice(input, values, baseline);
        const result = live ? { ...acceptance, report: input } : acceptance;
        if (values.output !== undefined) saveReport(values.output, result, [values.input, values.baseline]);
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
    } catch (error) {
        console.log(JSON.stringify({ ok: false, diagnostics: [error.message] }));
        process.exitCode = 1;
    }
}
