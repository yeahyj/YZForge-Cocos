import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditGameBindings } from '../tools/forge/game-bindings.mjs';
import { runForgeCli } from '../tools/forge/cli.mjs';
test('Forge CLI validates subcommand options before writing any output', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-cli-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'registry.ts');
    await mkdir(join(root, 'bundle'));
    await writeFile(output, 'already here');
    const flags = ['--bundleDir=bundle', '--bundle', 'res-test', '--out=registry.ts'];
    for (const value of ['', 'abc', '-1', '2.5']) {
        const result = await runForgeCli(['bundle-report', '--mainMaxBytes=' + value], root);
        assert.equal(result.diagnostics[0].code, 'FORGE_CLI_ARGS');
        assert.match(result.diagnostics[0].message, /--mainMaxBytes/);
    }
    assert.equal((await runForgeCli(['audit', '--channel=wechta'], root)).diagnostics[0].code, 'FORGE_CLI_ARGS');
    for (const invalid of [
        ['--check'],
        ['--stdout=false'],
        ['--stdout', 'false'],
        ['--out'],
        ['--out='],
        ['--bundelDir=bundle'],
    ]) {
        const result = await runForgeCli(['asset-keys', ...flags, ...invalid], root);
        assert.equal(result.command, 'asset-keys');
        assert.equal(result.diagnostics[0].code, 'FORGE_CLI_ARGS');
        assert.equal(await readFile(output, 'utf8'), 'already here');
    }
    const result = await runForgeCli(['--const=TestAssets', 'asset-keys', ...flags, '--stdout'], root);
    assert.equal(result.ok, true);
    const generated = await readFile(output, 'utf8');
    assert.match(generated, /export const TestAssets/);
    assert.ok('source' in result.summary);
    assert.equal(result.summary.source, generated);
});

test('the binding gate detects Cocos find imports and allows Array.find', async (t) => {
    const work = await mkdtemp(join(tmpdir(), 'forge-bind-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    await writeFile(
        join(work, 'Lookup.ts'),
        [
            'import { find as lookup } from "cc";',
            'import * as engine from "cc";',
            'lookup("Canvas");',
            'engine.find("Canvas");',
            '[1, 2].find(n => n > 1);',
        ].join('\n'),
    );
    const result = await auditGameBindings(work, { scripts: ['*.ts'], assets: ['*.prefab'] });
    assert.deepEqual(
        result.diagnostics
            .filter((d: { code: string }) => d.code === 'FORGE_BINDING_UNTYPED')
            .map((d: { line: number }) => d.line),
        [1, 4],
    );
});
