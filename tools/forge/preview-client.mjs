import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call } from './mcp.mjs';

export async function until(read, label, timeout = 45000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const value = await read();
        if (value) return value;
        await delay(100);
    }
    throw Error('Timed out waiting for ' + label);
}

export function localUrl(value) {
    const endpoint = new URL(value);
    if (
        !['http:', 'https:'].includes(endpoint.protocol) ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) ||
        endpoint.username ||
        endpoint.password
    )
        throw Error('Use an HTTP(S) preview on localhost.');
    return endpoint.href;
}

export async function withPreview(
    { url = process.env.FORGE_SMOKE_URL, headed = false, gpu = false, allowError = (_log) => false },
    work,
) {
    if (!url) {
        await call('get_editor_state');
        url = (await call('get_preview_mode')).data.localUrl;
        assert.ok(url, 'Enable browser preview in Creator');
    }
    url = localUrl(url);
    const base = await realpath(tmpdir());
    const profile = await mkdtemp(join(base, 'forge-preview-'));
    const binary =
        process.env.CHROME_BIN ??
        (process.platform === 'win32'
            ? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe')
            : 'google-chrome');
    const browser = spawn(
        binary,
        [
            ...(headed ? [] : ['--headless=new']),
            '--no-first-run',
            '--no-default-browser-check',
            ...(headed
                ? []
                : gpu
                  ? ['--enable-gpu', ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : [])]
                  : ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']),
            '--remote-debugging-port=0',
            '--user-data-dir=' + profile,
            '--window-size=1280,900',
            'about:blank',
        ],
        { windowsHide: true, stdio: 'ignore' },
    );
    let ws;
    const exited = new Promise((resolve) => {
        browser.once('exit', resolve);
        browser.once('error', resolve);
    });
    try {
        let launchError;
        exited.then((reason) => {
            launchError = reason instanceof Error ? reason : Error('Chrome exited before connecting: ' + reason);
        });
        const port = await until(() => {
            if (launchError) throw launchError;
            return readFile(join(profile, 'DevToolsActivePort'), 'utf8').then(
                (s) => s.split('\n')[0],
                () => null,
            );
        }, 'Chrome debugging port');
        const tabs = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json());
        ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
            ws.onopen = resolve;
            ws.onerror = reject;
        });
        let id = 0;
        const replies = new Map();
        const unexpected = [];
        const rememberError = (detail) => {
            if (unexpected.length < 16) unexpected.push(String(detail).slice(0, 4096));
        };
        ws.onclose = () => {
            for (const job of replies.values()) job.reject(Error('Chrome connection closed'));
            replies.clear();
        };
        ws.onmessage = (event) => {
            const message = JSON.parse(event.data);
            if (message.method === 'Runtime.exceptionThrown') {
                const detail = message.params.exceptionDetails;
                rememberError(detail.exception?.description ?? detail.text);
            } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
                const log = message.params.args.map((arg) => arg.value ?? arg.description).join(' ');
                if (!allowError(log)) rememberError(log);
            }
            const waiter = replies.get(message.id);
            if (!waiter) return;
            replies.delete(message.id);
            if (message.error) waiter.reject(Error(message.error.message));
            else waiter.resolve(message.result);
        };
        let activeSession;
        const send = (method, params = {}, sessionId = activeSession) =>
            new Promise((resolve, reject) => {
                const key = ++id;
                const timer = setTimeout(() => {
                    replies.delete(key);
                    reject(Error('CDP timed out for ' + method));
                }, 30000);
                const finish = (fn) => (value) => {
                    clearTimeout(timer);
                    fn(value);
                };
                replies.set(key, { resolve: finish(resolve), reject: finish(reject) });
                try {
                    ws.send(JSON.stringify({ id: key, method, params, sessionId }));
                } catch (error) {
                    clearTimeout(timer);
                    replies.delete(key);
                    reject(error);
                }
            });
        const readPreview = async (expression) => {
            const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (value.exceptionDetails)
                throw Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
            return value.result.value;
        };
        const evaluate = strictEvaluator(readPreview, unexpected);
        const watchErrors = async () => {
            await send('Runtime.enable');
            // Creator 的控制台有时只转发 PromiseRejectionEvent，保留原始异常和脚本位置。
            await send('Page.addScriptToEvaluateOnNewDocument', {
                source: "addEventListener('unhandledrejection', event => console.error('Unhandled rejection', event.reason?.stack ?? event.reason), true)",
            });
        };
        await watchErrors();
        await send('Page.navigate', { url });
        return await work({
            send,
            evaluate,
            readPreview,
            watchErrors,
            unexpected,
            url,
            exited,
            selectSession: (session) => {
                activeSession = session;
            },
        });
    } finally {
        if (ws?.readyState === 1) ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
        ws?.close();
        if (browser.exitCode === null) await Promise.race([exited, delay(500)]);
        browser.kill();
        await exited;
        if (dirname(await realpath(profile)) === base && basename(profile).startsWith('forge-preview-'))
            await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

// An awaited browser operation can span hundreds of frames. Check both sides of that interval.
export function strictEvaluator(read, errors) {
    const check = () => {
        if (errors.length) throw Error('Unexpected preview error: ' + errors.slice(0, 4).join('\n'));
    };
    return async (expression) => {
        check();
        const result = await read(expression);
        check();
        return result;
    };
}
