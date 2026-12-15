import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { encodeUuid } from '../tools/forge/asset-metadata.mjs';
import { auditBuildOutput } from '../tools/forge/build-output-audit.mjs';

const layout = { features: {}, resourceBundles: { 'assets/res/lobby': 'res-lobby' }, preloadBundles: ['main'] };
const startup = JSON.stringify({ assets: { preloadBundles: ['main'] } });

test('allows an omitted blank resource bundle only while its source contains no actual assets', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-empty-bundle-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'build');
    const apk = join(root, 'starter.apk');
    await mkdir(join(output, 'src'), { recursive: true });
    await writeFile(join(root, 'forge.config.json'), JSON.stringify({ layout }));
    await writeFile(join(output, 'game.js'), 'start()');
    await writeFile(join(output, 'game.json'), '{}');
    await writeFile(join(output, 'src/settings.json'), startup);
    await writeFile(
        apk,
        zipSync({
            'AndroidManifest.xml': strToU8('binary manifest fixture'),
            'lib/arm64-v8a/libcocos.so': strToU8('native library fixture'),
            'assets/src/settings.json': strToU8(startup),
        }),
    );
    const mini = () => auditBuildOutput(output, { root });
    const native = () => auditBuildOutput(apk, { root, channel: 'android-apk' });
    assert.equal((await mini()).diagnostics[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
    assert.equal((await native()).diagnostics[0].code, 'FORGE_NATIVE_BUNDLE_MISSING');
    const folder = join(root, 'assets/res/lobby/prefabs');
    await mkdir(folder, { recursive: true });
    await writeFile(folder + '.meta', '{}');
    await writeFile(join(folder, '.gitkeep'), '');
    assert.deepEqual((await mini()).diagnostics, []);
    assert.deepEqual((await native()).diagnostics, []);
    await writeFile(join(folder, 'Panel.prefab'), '[]');
    assert.equal((await mini()).diagnostics[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
    assert.equal((await native()).diagnostics[0].code, 'FORGE_NATIVE_BUNDLE_MISSING');
});

test('checks mini game resources against the delivered manifest', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-mini-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'build');
    const resource = join(output, 'subpackages/res-lobby');
    await mkdir(resource, { recursive: true });
    await mkdir(join(output, 'src'));
    await writeFile(join(root, 'forge.config.json'), JSON.stringify({ layout }));
    await writeFile(join(output, 'game.js'), 'require("./application.js")');
    await writeFile(join(output, 'src/settings.json'), startup);
    await writeFile(join(resource, 'config.json'), '{"name":"res-lobby"}');
    assert.equal((await auditBuildOutput(output, { root })).ok, false);
    await writeFile(join(output, 'game.json'), '{}');
    assert.equal((await auditBuildOutput(output, { root })).diagnostics[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
    await writeFile(
        join(output, 'game.json'),
        JSON.stringify({ subpackages: [{ name: 'res-lobby', root: 'subpackages/res-lobby/' }] }),
    );
    assert.equal((await auditBuildOutput(output, { root })).diagnostics[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
    const uuid = 'e16885a3-9e08-40ba-a250-9730260e814f';
    const folder = join(resource, 'import', 'e1');
    await mkdir(folder, { recursive: true });
    const manifest = {
        name: 'res-lobby',
        uuids: [encodeUuid(uuid)],
        paths: { 0: ['config/stages', 0] },
        types: ['cc.JsonAsset'],
    };
    const writeManifest = (data: object) => writeFile(join(resource, 'config.json'), JSON.stringify(data));
    const inspect = async () => (await auditBuildOutput(output, { root })).diagnostics;
    await writeManifest(manifest);
    assert.match((await inspect())[0].message, /Missing or empty import/);
    await writeFile(join(folder, uuid + '.json'), '');
    assert.equal((await inspect())[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
    await writeFile(join(folder, uuid + '.json'), '[1]');
    assert.deepEqual(await inspect(), []);
    await writeManifest({ ...manifest, packs: { e1pack: [0] }, versions: { import: ['e1pack', 'abc'] } });
    assert.match((await inspect())[0].message, /e1pack\.abc\.json/);
    await writeFile(join(folder, 'e1pack.abc.json'), '[1]');
    assert.deepEqual(await inspect(), []);
    await writeFile(join(folder, uuid + '@frame.json'), '[1]');
    await writeFile(join(root, 'forge.config.json'), JSON.stringify({ layout: { ...layout, excludedUuids: [uuid] } }));
    await writeFile(
        join(resource, 'config.json'),
        JSON.stringify({ name: 'res-lobby', uuids: [encodeUuid(uuid) + '@frame'] }),
    );
    const plain = await auditBuildOutput(output, { root });
    assert.deepEqual(
        plain.diagnostics.map((d) => d.code),
        ['FORGE_EXCLUDED_ASSET_EMITTED'],
    );
    await rename(join(resource, 'config.json'), join(resource, 'config.abcd-42.json'));
    const hashed = await auditBuildOutput(output, { root });
    assert.deepEqual(
        hashed.diagnostics.map((d) => d.code),
        ['FORGE_EXCLUDED_ASSET_EMITTED'],
    );
    await writeFile(join(resource, 'config.abcd-42.json'), '{"name":"wrong-bundle"}');
    assert.equal((await auditBuildOutput(output, { root })).diagnostics[0].code, 'FORGE_BUILD_RESOURCE_MISSING');
});

test('reports a feature script registered in main even when its subpackage also contains it', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-script-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const feature = 'assets/code/lobby';
    const bundle = 'code-lobby';
    const output = join(root, 'build');
    const sub = 'subpackages/' + bundle;
    await mkdir(join(root, feature), { recursive: true });
    await mkdir(join(output, sub), { recursive: true });
    await writeFile(join(root, 'forge.config.json'), JSON.stringify({ layout: { features: { [feature]: bundle } } }));
    await writeFile(join(root, feature + '.meta'), JSON.stringify({ userData: { bundleName: bundle } }));
    const uuid = '1d82ebf9-0744-4168-b1ab-8b757aaedaec';
    await writeFile(join(root, feature, 'Entry.ts.meta'), JSON.stringify({ uuid }));
    const registration = 'cc._RF.push({}, "' + encodeUuid(uuid) + '", "Entry");';
    await writeFile(join(output, 'game.json'), JSON.stringify({ subpackages: [{ name: bundle, root: sub }] }));
    await writeFile(join(output, sub, 'index.js'), registration);
    await writeFile(join(output, 'game.js'), 'start()');
    assert.deepEqual((await auditBuildOutput(output, { root })).diagnostics, []);
    await writeFile(join(output, 'game.js'), registration);
    const result = await auditBuildOutput(output, { root });
    assert.equal(result.diagnostics[0].code, 'FORGE_MAIN_CONTAINS_FEATURE');
});

test('audits packaged Android and iOS layouts and rejects an incomplete native export', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-native-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'forge.config.json'), JSON.stringify({ layout }));
    const apk = join(root, 'starter.apk');
    const entries = {
        'AndroidManifest.xml': strToU8('binary manifest fixture'),
        'lib/arm64-v8a/libcocos.so': strToU8('native library fixture'),
        'assets/src/settings.json': strToU8(startup),
        'assets/assets/res-lobby/cc.config.json': strToU8('{"name":"res-lobby"}'),
    };
    await writeFile(apk, zipSync(entries));
    const android = await auditBuildOutput(apk, { root, channel: 'android-apk' });
    assert.deepEqual(android.diagnostics, []);
    assert.ok('architectures' in android);
    assert.deepEqual(android.architectures, ['arm64-v8a']);
    assert.equal((await auditBuildOutput(root, { root, channel: 'android-apk' })).ok, false);
    const aab = join(root, 'starter.aab');
    const baseEntries = Object.fromEntries(
        Object.entries(entries).map(([name, bytes]) => [
            name === 'AndroidManifest.xml' ? 'base/manifest/' + name : 'base/' + name,
            bytes,
        ]),
    );
    await writeFile(aab, zipSync(baseEntries));
    assert.deepEqual((await auditBuildOutput(aab, { root, channel: 'android-apk' })).diagnostics, []);
    const ipa = join(root, 'starter.ipa');
    const iosFiles = {
        'Payload/Starter.app/Info.plist': strToU8('plist fixture'),
        'Payload/Starter.app/data/src/settings.json': strToU8(startup),
        'Payload/Starter.app/data/assets/res-lobby/cc.config.json': entries['assets/assets/res-lobby/cc.config.json'],
    };
    await writeFile(ipa, zipSync(iosFiles));
    assert.equal(
        (await auditBuildOutput(ipa, { root, channel: 'ios-app' })).diagnostics[0].code,
        'FORGE_NATIVE_PACKAGE_LAYOUT',
    );
    await writeFile(
        ipa,
        zipSync({ ...iosFiles, 'Payload/Starter.app/Starter': new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]) }),
    );
    assert.deepEqual((await auditBuildOutput(ipa, { root, channel: 'ios-app' })).diagnostics, []);
    await writeFile(apk, zipSync({ ...entries, 'assets/assets/res-lobby/cc.config.json': new Uint8Array() }));
    assert.equal(
        (await auditBuildOutput(apk, { root, channel: 'android-apk' })).diagnostics[0].code,
        'FORGE_NATIVE_BUNDLE_MISSING',
    );
});

test('counts local, remote and shared bytes once and rejects ambiguous startup settings', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-budget-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'game');
    for (const dir of ['remote', 'src/chunks', 'sub/app']) await mkdir(join(output, dir), { recursive: true });
    const game = JSON.stringify({ subpackages: [{ root: 'sub/app' }] });
    await writeFile(join(output, 'game.json'), game);
    await writeFile(join(output, 'game.js'), 'run()');
    await writeFile(join(output, 'src/chunks/index.js'), 'code');
    await writeFile(join(output, 'remote/data'), 'remote');
    await writeFile(join(output, 'sub/app/data'), 'sub');
    const report = await auditBuildOutput(output, { root });
    assert.ok('mainBytes' in report);
    assert.deepEqual(
        [
            report.mainBytes,
            report.subpackagesTotalBytes,
            report.sharedChunksBytes,
            report.remoteBytes,
            report.totalBytes,
        ],
        [game.length + 9, 3, 4, 6, game.length + 12],
    );
    await writeFile(join(output, 'src/settings.json'), startup);
    await writeFile(join(output, 'src/settings.abc.json'), startup);
    assert.equal((await auditBuildOutput(output, { root })).diagnostics[0].code, 'FORGE_BUILD_DIR_INVALID');
    const apk = join(root, 'bad.apk');
    await writeFile(apk, zipSync({ 'assets/src/settings.json': strToU8('{"assets":{"preloadBundles":[null]}}') }));
    const invalid = await auditBuildOutput(apk, { root, channel: 'android-apk' });
    assert.ok(invalid.diagnostics.some((d: { code: string }) => d.code === 'FORGE_NATIVE_PACKAGE_INVALID'));
});
