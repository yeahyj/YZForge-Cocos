import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withPreview, until } from './preview-client.mjs';
import { withInspector } from './inspect.mjs';

export async function installPanel({ readPreview, send }) {
    // Creator 预览自带面板。新建的独立 Chrome 会话在刷新后也自动展开。
    await send('Page.addScriptToEvaluateOnNewDocument', { source: 'globalThis.__FORGE_OPEN_PANEL__ = true;' });
    await until(() => readPreview('!!globalThis.__FORGE_DEVTOOLS__?.snapshot()?.frame.frames'), 'Forge preview');
    await readPreview('globalThis.__FORGE_DEVTOOLS__.openPanel()');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await withPreview({ url: process.argv[2], headed: true }, async (client) => {
        await installPanel(client);
        await withInspector(process.cwd(), client, () => {
            console.log(
                'Forge DevTools 已连接。F8 展开或收起面板，forge inspect 可读取当前会话。关闭本次预览窗口即可退出。',
            );
            return client.exited;
        });
    });
}
