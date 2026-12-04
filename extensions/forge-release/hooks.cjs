'use strict';

const { resolve } = require('node:path');
const { readFile } = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

exports.throwError = true;
exports.onAfterBuild = async function (options, result) {
    const root = resolve(__dirname, '../..');
    let channel = 'wechat';
    if (options.platform === 'bytedance-mini-game') {
        const project = JSON.parse(await readFile(resolve(root, 'forge.config.json'), 'utf8'));
        channel = project.channel === 'douyin-iap' ? 'douyin-iap' : 'douyin';
    }
    const args = [
        resolve(root, 'tools/forge/cli.mjs'),
        'release-check',
        '--channel',
        channel,
        '--buildDir',
        result.dest,
    ];
    try {
        const { stdout } = await promisify(execFile)(process.env.FORGE_NODE || 'node', args, {
            cwd: root,
            windowsHide: true,
        });
        const { summary } = JSON.parse(stdout);
        console.info(
            '[Forge] %s main=%d bytes, subpackages=%d',
            channel,
            summary.mainBytes,
            summary.subpackages.length,
        );
    } catch (error) {
        throw new Error(error.stdout || error.stderr || error.message, { cause: error });
    }
};
