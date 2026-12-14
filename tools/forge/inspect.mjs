import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    const control = (node) => globalThis.__FORGE_DEVTOOLS__.controlName(node.name);
    const buttons = scene
        .getComponentsInChildren(cc.Button)
        .filter((button) => button.enabledInHierarchy && button.interactable)
        .slice(0, 256)
        .map((button) => {
            const name = control(button.node);
            if (!camera || !canvas?.width || !canvas.height) return { name };
            const point = camera.worldToScreen(button.node.worldPosition);
            return {
                name,
                x: Math.round(rect.left + (point.x / canvas.width) * rect.width),
                y: Math.round(rect.bottom - (point.y / canvas.height) * rect.height),
            };
        });
    const labels = scene
        .getComponentsInChildren(cc.Label)
        .filter((label) => label.enabledInHierarchy)
        .slice(0, 256)
        .map((label) => ({ name: control(label.node) }));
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

/** 读取已打开的面板会话。没有面板时保留原有本机 Creator 预览检查，并标明使用了全新环境。 */
export async function inspectPreview(root, flags = {}) {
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
