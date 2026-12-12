import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractImports } from '../tools/forge/module-resolution.mjs';
import { prefabTree, selectPrefabNode } from '../tools/forge/prefab-graph.mjs';
import { discoverViews } from '../tools/forge/prefab-bindings.mjs';
import { readViewComponents } from '../tools/forge/view-components.mjs';
import { createSourceWorkspace } from '../tools/forge/module-resolution.mjs';
import { reconcileOutputs, writeOutputManifest } from '../tools/forge/luban-outputs.mjs';
import { createGeneratedAssets } from '../tools/forge/generated-assets.mjs';

test('checks a wide prefab in one sibling scan and keeps ambiguous and missing paths distinct', () => {
    let reads = 0;
    const children = Array.from({ length: 1000 }, (_, i) => ({
        get name() {
            reads++;
            return 'node_' + i;
        },
    }));
    const root = { children: [...children, { name: 'Repeated' }, { name: 'Repeated' }] };
    const indexes = new Map();
    for (let i = 0; i < children.length; i++)
        assert.equal(selectPrefabNode(root, 'node_' + i, indexes).node, children[i]);
    assert.match(selectPrefabNode(root, 'Repeated', indexes).problem ?? '', /ambiguous sibling/);
    assert.match(selectPrefabNode(root, 'Absent', indexes).problem ?? '', /missing node/);
    assert.equal(reads, children.length);
});

test('does not treat an editor-side AssetDB rejection as a successful batch', async () => {
    const files = [{ relPosix: 'assets/code/Source.ts', kind: 'typescript', content: 'export {};\n' }];
    await assert.rejects(
        createGeneratedAssets('mock', files, () => ({
            async call(tool: string) {
                if (tool === 'execute_javascript') return { data: { ok: false, error: { message: 'AssetDB denied' } } };
            },
        })),
        /AssetDB denied/,
    );
});

test('rejects a repeated serialized child before expanding a cyclic node graph', async () => {
    const root = { __id__: 1 };
    await assert.rejects(
        prefabTree([{ data: root }, { _name: 'Loop', _children: [root] }], () => undefined),
        /cyclic node.*Loop/,
    );
});

test('preserves AssetDB UUIDs when a later creation batch fails', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-generated-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = Array.from({ length: 13 }, (_, i) => ({
        relPosix: 'view' + i + '.ts',
        content: 'export {};\n',
        kind: 'typescript',
    }));
    const client = {
        async call(tool: string, args?: { args?: { files: { url: string; source: string }[] } }) {
            if (tool === 'get_project_info') return;
            const batch = args!.args!.files;
            if (batch.length === 1) throw new Error('batch interrupted');
            for (const file of batch) {
                const path = join(root, file.url.slice(5));
                await writeFile(path, file.source);
                await writeFile(path + '.meta', JSON.stringify({ uuid: '52a6a8e4-de65-48e5-b07e-1ddfc290e5a5' }));
            }
        },
    };
    await assert.rejects(
        createGeneratedAssets(root, files, () => client),
        /batch interrupted/,
    );
    assert.equal(
        JSON.parse(await readFile(join(root, 'view0.ts.meta'), 'utf8')).uuid,
        '52a6a8e4-de65-48e5-b07e-1ddfc290e5a5',
    );
});

test('uses offline generation only when every connection in an aggregate was refused', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-connections-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = { relPosix: 'generated.ts', kind: 'typescript', content: 'export {};\n' };
    const failure = (code: string) => Object.assign(new Error(code), { code });
    const aggregate = (...errors: (Error & { code: string })[]) =>
        Object.assign(new AggregateError(errors), { code: errors[0].code });
    const refused = failure('ECONNREFUSED'),
        denied = failure('EACCES');
    const generate = (error: Error) =>
        createGeneratedAssets(root, [file], () => ({
            async call() {
                throw new TypeError('fetch failed', { cause: error });
            },
        }));
    for (const error of [
        aggregate(refused, denied),
        aggregate(denied, refused),
        aggregate(refused, aggregate(denied, refused)),
    ]) {
        await assert.rejects(generate(error), (errorThrown) => (errorThrown as Error).cause === error);
        await assert.rejects(readFile(join(root, file.relPosix)), { code: 'ENOENT' });
    }
    await generate(aggregate(refused, aggregate(refused, refused)));
    assert.equal(await readFile(join(root, file.relPosix), 'utf8'), file.content);
    assert.ok(JSON.parse(await readFile(join(root, file.relPosix + '.meta'), 'utf8')).uuid);
});

test('resolves overrides and component removal independently for two instances of one prefab', async () => {
    const asset = { __uuid__: '52a6a8e4-de65-48e5-b07e-1ddfc290e5a5' };
    const source = [
        { data: { __id__: 1 } },
        {
            _name: 'Row',
            _prefab: { fileId: 'row' },
            _components: [{ __type__: 'cc.Label', __prefab: { fileId: 'label' } }],
        },
    ];
    const nodes = ['one', 'two'].map((name) => ({
        _prefab: {
            asset,
            instance: {
                fileId: name,
                propertyOverrides: [{ targetInfo: { localID: ['row'] }, propertyPath: ['_name'], value: name }],
                removedComponents: name === 'one' ? [{ localID: ['label'] }] : [],
            },
        },
    }));
    const tree = await prefabTree([{ data: { __id__: 1 } }, { _children: nodes }], async () => source);
    assert.deepEqual(
        tree?.children.map((node: { name: string; components: unknown[] }) => [node.name, node.components.length]),
        [
            ['one', 0],
            ['two', 1],
        ],
    );
});

test('includes inline TypeScript import types in bundle boundary checks', () => {
    const [edge] = extractImports('entry.ts', 'type X = import("@code/battle/private").X;');
    assert.equal(edge.spec, '@code/battle/private');
    assert.equal(edge.typeOnly, true);
});

test('flags the previous Luban asset path when a table is rerouted', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-route-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const previous = 'assets/res/lobby/config/items.json',
        next = 'assets/res/battle/config/items.json';
    const manifest = { 'json/items.json': { path: previous, uuid: 'existing', sha256: 'old' } };
    await writeFile(join(root, 'outputs.json'), JSON.stringify(manifest));
    const diagnostics = await reconcileOutputs(
        root,
        { outputManifest: 'outputs.json' },
        [{ kind: 'json', relPosix: next, absPath: join(root, next), content: '[]' }],
        false,
    );
    assert.ok(diagnostics.some((d) => d.message.includes(previous)));
    assert.deepEqual(JSON.parse(await readFile(join(root, 'outputs.json'), 'utf8')), manifest);
});

test('preserves a registered Luban identity when both source and metadata are missing', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'forge-identity-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const rel = 'assets/res/lobby/config/items.json',
        target = join(root, rel);
    const manifest = { 'json/items.json': { path: rel, uuid: 'original', sha256: 'old' } };
    const config = { outputManifest: 'outputs.json' },
        files = [{ relPosix: rel, absPath: target, kind: 'json', content: '[]' }];
    const list = join(root, config.outputManifest);
    await writeFile(list, JSON.stringify(manifest));
    const issues = await reconcileOutputs(root, config, files, true);
    assert.ok(issues.some((d) => d.code === 'FORGE_LUBAN_OUTPUT_MANIFEST' && d.message.includes(rel)));
    await mkdir(join(root, 'assets/res/lobby/config'), { recursive: true });
    await writeFile(target + '.meta', JSON.stringify({ uuid: 'unrelated' }));
    await assert.rejects(writeOutputManifest(root, config, files), /identity changed/);
    assert.deepEqual(JSON.parse(await readFile(list, 'utf8')), manifest);
    await writeFile(target + '.meta', JSON.stringify({ uuid: 'original' }));
    assert.deepEqual(await reconcileOutputs(root, config, files, true), []);
});

test('validates inherited prefab roles and resolves reference overrides in each instance', async () => {
    const path = 'assets/res/lobby/prefabs/LobbyShopPopup.prefab';
    const base = JSON.parse(await readFile(path, 'utf8')),
        id = JSON.parse(await readFile(path + '.meta', 'utf8')).uuid;
    const viewScript = 'assets/code/lobby/shop/LobbyShopPopup.ts';
    const components = await readViewComponents(process.cwd(), [viewScript], createSourceWorkspace());
    const script = base.find((r: Record<string, unknown>) => 'forgePanel' in r);
    const viewId = base[script.__prefab.__id__].fileId;
    const root = base[base[0].data.__id__],
        rootId = base[root._prefab.__id__].fileId;
    const panel = base[script.forgePanel.__id__],
        panelId = base[panel._prefab.__id__].fileId;
    const asset = { __uuid__: id };
    const instance = (fileId: string, broken = false) => ({
        _prefab: {
            asset,
            instance: {
                fileId,
                propertyOverrides: broken
                    ? [{ targetInfo: { localID: [viewId] }, propertyPath: ['forgePanel'], value: null }]
                    : [],
            },
        },
    });
    const baseTree = await prefabTree(base, () => undefined);
    const validate = async (records: unknown[]) => {
        const tree = await prefabTree(records, (uuid: string) => (uuid === id ? base : undefined));
        const diagnostics: { code: string; message: string }[] = [];
        discoverViews(
            [
                { path, tree: baseTree },
                { path: 'test.prefab', tree },
            ],
            components,
            { components: 0, paths: 0, authoredViewRoles: 0 },
            (code: string, message: string) => diagnostics.push({ code, message }),
        );
        return diagnostics;
    };
    const header = { data: { __id__: 1 } };
    assert.deepEqual(await validate([header, instance('variant')]), []);
    assert.ok((await validate([header, instance('changed', true)])).some((d) => d.message.includes('forgePanel')));
    const makePair = (dest: number, targetId: string) => [
        header,
        {
            _children: [{ __id__: 2 }, { __id__: 3 }],
            _prefab: {
                targetOverrides: [
                    {
                        source: { __id__: 2 },
                        sourceInfo: { localID: [viewId] },
                        propertyPath: ['forgePanel'],
                        target: { __id__: dest },
                        targetInfo: { localID: [targetId] },
                    },
                ],
            },
        },
        instance('left'),
        instance('right'),
    ];
    assert.deepEqual(await validate(makePair(2, panelId)), []);
    assert.ok((await validate(makePair(2, 'missing-node'))).some((d) => d.message.includes('forgePanel')));
    assert.ok((await validate(makePair(3, panelId))).some((d) => d.message.includes('forgePanel')));
    assert.ok((await validate(makePair(2, rootId))).some((d) => d.message.includes('mask host')));
});
