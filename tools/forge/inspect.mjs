import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { localUrl, until, withPreview } from './preview-client.mjs';

// 唯一允许的页面查询。与回放隔离，不读取标签文本、输入框、账户或存档。
function observe() {
    const { cc, document } = globalThis;
    const model = globalThis.__FORGE_DEVTOOLS__?.snapshot();
    if (model?.schema !== 'forge/inspect/v1') return null;
    const scene = cc.director.getScene();
    if (!scene) return null;
    const canvas = document.querySelector('#GameCanvas');
    const camera = scene.getComponentInChildren(cc.Canvas)?.cameraComponent;
    const rect = canvas?.getBoundingClientRect();
    const lookup = globalThis.__FORGE_DEVTOOLS__.controls();
    const buttons = scene
        .getComponentsInChildren(cc.Button)
        .filter((button) => button.enabledInHierarchy && button.interactable)
        .filter((button) => lookup.describe(button.node))
        .slice(0, 256)
        .map((button) => {
            const address = lookup.describe(button.node);
            const name = address.control;
            if (!camera || !canvas?.width || !canvas.height) return { name, ...address };
            const point = camera.worldToScreen(button.node.worldPosition);
            return {
                name,
                ...address,
                x: Math.round(rect.left + (point.x / canvas.width) * rect.width),
                y: Math.round(rect.bottom - (point.y / canvas.height) * rect.height),
            };
        });
    const labels = scene
        .getComponentsInChildren(cc.Label)
        .filter((label) => label.enabledInHierarchy)
        .map((label) => lookup.describe(label.node))
        .filter(Boolean)
        .slice(0, 256)
        .map((address) => ({ name: address.control, ...address }));
    return { ...model, buttons, labels };
}

const expression = '(' + observe.toString() + ')()';
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 32);

async function endpoint(root) {
    const actual = await realpath(root);
    const name = 'forge-inspect-' + digest(process.platform === 'win32' ? actual.toLowerCase() : actual);
    if (process.platform === 'win32') return '\\\\.\\pipe\\' + name;
    if (process.platform === 'linux') return '\0' + name;
    return join(tmpdir(), name + '.sock');
}

// 仅同机进程可访问的只读管道，参数仅用于核对预览地址，不接受脚本、路径或 CDP 指令。
export async function withInspector(root, { url, readPreview }, work) {
    const address = digest(localUrl(url));
    const clients = new Set();
    const server = createServer((socket) => {
        clients.add(socket);
        socket.on('close', () => clients.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.setTimeout(10000, () => socket.destroy());
        socket.setEncoding('utf8');
        let request = '';
        socket.on('data', async (chunk) => {
            request += chunk;
            if (request.length > 64) return socket.destroy();
            if (!request.endsWith('\n')) return;
            socket.pause();
            if (request !== 'snapshot\n' && request !== 'snapshot ' + address + '\n') {
                socket.end(JSON.stringify({ error: 'wrong-preview' }));
                return;
            }
            try {
                const snapshot = await readPreview(expression);
                if (!snapshot) throw Error('Not ready');
                socket.end(JSON.stringify({ snapshot }));
            } catch {
                socket.end(JSON.stringify({ error: 'unavailable' }));
            }
        });
    });
    const path = await endpoint(root);
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(path, resolve);
        });
        return await work();
    } finally {
        for (const socket of clients) socket.destroy();
        if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
}

async function activeSnapshot(root, url) {
    const path = await endpoint(root);
    return new Promise((resolve, reject) => {
        const socket = createConnection(path);
        let response = '',
            connected = false;
        socket.setTimeout(12000, () => socket.destroy(Error('Preview did not respond')));
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            connected = true;
            socket.write((url ? 'snapshot ' + digest(url) : 'snapshot') + '\n');
        });
        socket.on('data', (chunk) => {
            response += chunk;
            if (response.length > 8 * 1024 * 1024) socket.destroy(Error('Preview snapshot too large'));
        });
        socket.on('error', (error) => {
            if (!connected && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(undefined);
            else reject(Error('Cannot read active Forge DevTools session'));
        });
        socket.on('end', () => {
            try {
                const result = JSON.parse(response);
                if (result.error === 'wrong-preview')
                    return reject(Error('The active DevTools project uses a different preview URL.'));
                if (result.snapshot?.schema !== 'forge/inspect/v1') throw Error('Invalid response');
                resolve(result.snapshot);
            } catch {
                reject(Error('Active Forge DevTools preview has no readable snapshot.'));
            }
        });
    });
}

// Only project structural fields. Never echo arbitrary notes, messages, assertions or other content from a report.
async function inspectFile(file) {
    const info = await stat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error('Select a diagnostic JSON file up to 8 MiB.');
    let report;
    try {
        report = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    } catch {
        throw Error('Cannot read diagnostic JSON.');
    }
    const bundle = report?.schema === 'forge/diagnostic/v1';
    const state = bundle ? report.snapshot : report;
    const d = state?.diagnostics;
    if (
        state?.schema !== 'forge/inspect/v1' ||
        !state.counts ||
        !state.frame ||
        ![d?.timeline, d?.issues, d?.locks, d?.holdings, d?.faults].every(Array.isArray)
    )
        throw Error('Expected a Forge diagnostic or snapshot with a timeline.');
    const number = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
    const id = (v) =>
        typeof v === 'string' &&
        /^(?:#\d+|[\w.-]{1,96}|[a-z][a-z0-9-]{0,46}\/[a-z][a-z0-9-]{0,46})$/.test(v) &&
        !/\d{7}|password|token|secret|credential/i.test(v)
            ? v
            : undefined;
    const project = (obj, fields, read = number) =>
        Object.fromEntries(
            fields.split(' ').flatMap((k) => {
                const v = read(obj?.[k]);
                return v === undefined ? [] : [[k, v]];
            }),
        );
    const event = (e) => ({
        ...project(e, 'atMs instance durationMs line'),
        ...project(e, 'kind key control item', id),
    });
    let recordedSteps = 0;
    if (bundle && report.replay) {
        const { validateScenario } = await import('./preview-replay.mjs');
        recordedSteps = validateScenario(report).length;
    }
    return {
        schema: state.schema,
        connection: 'file',
        recordedSteps,
        frame: project(state.frame, 'frames p50Ms p95Ms p99Ms maxMs'),
        counts: project(
            state.counts,
            'scopes cleanups tasks windows locked pools leases loads residentBytes effects computed subscriptions',
        ),
        diagnostics: {
            issues: d.issues.slice(0, 32).map((i) => project(i, 'code subject', id)),
            locks: d.locks.slice(0, 256).map((l) => ({ ...project(l, 'instance by'), reason: id(l?.reason) })),
            holdings: d.holdings
                .slice(0, 256)
                .map((o) => ({ ...project(o, 'scope instance leases'), ...project(o, 'id view', id) })),
            faults: d.faults.slice(-32).map(event),
            timeline: d.timeline.slice(-200).map(event),
            truncated: !!d.truncated || d.timeline.length > 200,
        },
    };
}

/** 文件模式离线读取。在线模式优先读取已打开的面板会话，否则创建隔离预览。 */
export async function inspectPreview(root, flags = {}) {
    if (flags.file !== undefined) {
        if (flags.url !== undefined) throw Error('Choose either --file or --url.');
        return inspectFile(resolve(root, flags.file));
    }
    const url = flags.url === undefined ? undefined : localUrl(flags.url);
    const current = await activeSnapshot(root, url);
    if (current) return { ...current, connection: 'devtools' };
    try {
        return await withPreview({ url }, async ({ readPreview }) => {
            const first = await until(async () => {
                const state = await readPreview(expression);
                if (!state || state.frame.frames < 2) return null;
                const { scene, pages, popups, overlays } = state.ui;
                return [scene, ...pages, ...popups, ...overlays].some((win) => win?.state === 'active') && state;
            }, 'Forge preview');
            return { ...first, connection: 'isolated-preview' };
        });
    } catch {
        // 浏览器错误可能包含用户内容，不转发控制台或页面异常。
        throw Error('Cannot inspect the local game. Open a Creator browser preview or run npm run devtools.');
    }
}
