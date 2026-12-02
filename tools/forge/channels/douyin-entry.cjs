'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const marker = '// Forge: Douyin launch capture';
function capture(host, target) {
    if (target.__forgeDouyinLaunch) return;
    const state = { latest: host.getLaunchOptionsSync() };
    target.__forgeDouyinLaunch = state;
    host.onShow(function (value) {
        state.latest = value;
    });
}
const source = marker + '\n(' + capture.toString() + ')(tt, globalThis);\n';
async function install(output) {
    const manifestPath = path.join(output, 'game.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (manifest.enableIOSHighPerformanceMode !== true) {
        manifest.enableIOSHighPerformanceMode = true;
        await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 4) + '\n');
    }
    const file = path.join(output, 'game.js');
    const text = await fs.readFile(file, 'utf8');
    if (!text.startsWith(marker)) await fs.writeFile(file, source + text);
}
module.exports = { capture, source, install };
