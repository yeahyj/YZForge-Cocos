import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { encodeUuid } from '../../tools/forge/asset-metadata.mjs';
import { generateFeature } from '../../tools/forge/new-feature.mjs';

const defaultLayout = {
    features: { 'assets/code/lobby': 'code-lobby', 'assets/code/battle': 'code-battle' },
    resourceBundles: { 'assets/res/lobby': 'res-lobby', 'assets/res/battle': 'res-battle' },
};
export const entry = 'assets/code/lobby/LobbyModuleEntry.ts';
export const source = `import { registerViews as installViews } from '@forge/runtime/cocos-views';
@ccclass('lobby.LobbyModuleEntry') export class LobbyModuleEntry {
    install(ctx: unknown){ installViews(ctx,[/* keep this comment */]); }
}`;

interface SceneOptions {
    className: string;
    controls: { node: string; type: string }[];
}
// Execute the real detached scene script. Only the engine and its serialization format are simulated.
function runScene(code: string, args: SceneOptions, uuid: string) {
    class Node {
        readonly _children: Node[] = [];
        readonly _components: Record<string, unknown>[] = [];
        constructor(readonly _name: string) {}
        addChild(node: Node) {
            this._children.push(node);
        }
        addComponent(type: { id: string }) {
            const component = { __type__: type.id, setContentSize() {} };
            this._components.push(component);
            return component;
        }
        setPosition() {}
        destroy() {}
    }
    const cc = {
        Node,
        Prefab: class {
            destroy() {}
        },
        Color: class {},
        Layers: { Enum: { UI_2D: 1 } },
        UITransform: { id: 'cc.UITransform' },
        Label: { id: 'cc.Label', Overflow: { SHRINK: 1 } },
        Button: { id: 'cc.Button', Transition: { NONE: 0 } },
        js: { getClassByName: () => ({ id: encodeUuid(uuid) }) },
    };
    const EditorExtends = {
        PrefabUtils: { addPrefabInfo() {} },
        serialize({ data: root }: { data: Node }) {
            const panel = root._children[0];
            const view = root._components.find((c) => c.__type__ === encodeUuid(uuid))!;
            assert.equal(view.forgePanel, panel);
            if (args.controls.length) {
                assert.equal(view.forgeMaskHost, root);
                assert.equal(view.forgeContent, panel);
            }
            return JSON.stringify([
                { data: { __id__: 1 } },
                {
                    _name: root._name,
                    _components: [{ __type__: encodeUuid(uuid), forgePanel: { __id__: 2 } }],
                    _children: [{ __id__: 2 }],
                },
                panel,
            ]);
        },
    };
    return runInNewContext('(' + code + ')', { cc, EditorExtends })({ args });
}

export async function fixture(
    t: TestContext,
    layout: {
        defaultDomain?: string;
        features: Record<string, string>;
        resourceBundles: Record<string, string>;
    } = defaultLayout,
) {
    const project = { layout, gameBindings: { scripts: ['assets/code/**/*.ts'], assets: ['assets/res/**/*.prefab'] } };
    const root = await mkdtemp(join(tmpdir(), 'forge-new-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = (rel: string) => join(root, rel);
    const read = (rel: string) => readFile(path(rel), 'utf8');
    const exists = (rel: string) => existsSync(path(rel));
    const write = async (rel: string, text: string) => {
        await mkdir(dirname(path(rel)), { recursive: true });
        await writeFile(path(rel), text);
    };
    const writeMeta = (rel: string, uuid = randomUUID()) => write(rel + '.meta', JSON.stringify({ uuid }));
    await write('forge.config.json', JSON.stringify(project));
    const imports = {
        '@forge/contracts': './assets/forge/contracts.ts',
        '@forge/runtime/cocos-bridge': './assets/forge/runtime/cocos-bridge.ts',
        '@forge/runtime/cocos-views': './assets/forge/runtime/cocos-views.ts',
    };
    const paths = Object.fromEntries(Object.entries(imports).map(([key, value]) => [key, [value]]));
    await write('tsconfig.json', JSON.stringify({ compilerOptions: { paths } }));
    await write('import-map.json', JSON.stringify({ imports }));
    await write('assets/forge/contracts.ts', 'export function defineViewKey(){} export function defineAssetKey(){}');
    await write(
        'assets/forge/runtime/cocos-views.ts',
        'export function registerViews(){} export function definePage(){} export function definePopup(){}',
    );
    await write(
        'assets/forge/runtime/cocos-bridge.ts',
        "import { Component } from 'cc'; export class ForgeView extends Component {}",
    );
    await write(
        'temp/declarations/cc.d.ts',
        `declare module 'cc' { export class Component {} export class Button extends Component {} export class Label extends Component {} }`,
    );
    for (const directory of Object.keys(layout.features)) {
        const slug = directory.slice('assets/code/'.length);
        const domain = slug
            .split('-')
            .map((part) => part[0].toUpperCase() + part.slice(1))
            .join('');
        const file = entry.replaceAll('Lobby', domain).replaceAll('lobby', slug);
        await write(file, source.replaceAll('Lobby', domain).replaceAll('lobby', slug));
        await writeMeta(file);
    }
    for (const directory of Object.keys(layout.resourceBundles)) await mkdir(path(directory), { recursive: true });
    await mkdir(path('assets/code/shared/contracts'), { recursive: true });
    await mkdir(path('tests'));
    const operations: string[] = [];
    const hooks: {
        onCreate?: (rel: string) => Promise<void>;
        onRefresh?: (rel: string) => Promise<void>;
        beforeScene?: () => Promise<void>;
        corrupt?: boolean;
    } = {};
    const uuids = new Map<string, string>();
    async function request(
        service: string,
        method: string,
        url: string,
        content: string | null,
        options?: { overwrite: boolean; rename: boolean },
    ) {
        assert.equal(service, 'asset-db');
        assert.match(url, /^db:\/\/assets\//);
        const rel = url.slice(5);
        operations.push(method + ' ' + rel);
        if (method === 'query-asset-info') return uuids.has(rel) ? { uuid: uuids.get(rel), url } : null;
        if (method === 'create-asset') {
            await hooks.onCreate?.(rel);
            assert.equal(options?.overwrite, false);
            assert.equal(options?.rename, false);
            const uuid = randomUUID();
            if (content === null) await mkdir(path(rel));
            else await writeFile(path(rel), content, { flag: 'wx' });
            await writeMeta(rel, uuid);
            uuids.set(rel, uuid);
            return { uuid, url };
        }
        if (method === 'refresh-asset') {
            await hooks.onRefresh?.(rel);
            return true;
        }
        if (method === 'delete-asset') {
            assert(uuids.delete(rel));
            if (rel.endsWith('.ts') || rel.endsWith('.prefab')) await unlink(path(rel));
            else await rmdir(path(rel));
            await unlink(path(rel + '.meta'));
            return true;
        }
        throw Error('Unexpected AssetDB request ' + method);
    }
    const connect = () => ({
        async call(method: string, payload?: unknown) {
            if (method === 'get_project_info') {
                operations.push(method);
                return { data: { projectPath: root } };
            }
            assert.equal(method, 'execute_javascript');
            const params = payload as { context: string; code: string; args: SceneOptions };
            if (params.context === 'scene') {
                await hooks.beforeScene?.();
                const uuid = [...uuids].find(([rel]) => rel.endsWith('/' + params.args.className + '.ts'))?.[1];
                assert(uuid);
                const args = hooks.corrupt ? { ...params.args, controls: [] } : params.args;
                return { data: { ok: true, result: runScene(params.code, args, uuid) } };
            }
            const run = runInNewContext('(' + params.code + ')', { Editor: { Message: { request } } });
            return { data: { ok: true, result: await run({ args: params.args }) } };
        },
        schemas: async () => [],
    });
    const generate = (
        ...args: string[]
    ): Promise<{
        ok: boolean;
        diagnostics: { code: string; message: string }[];
        summary: unknown;
    }> =>
        generateFeature(
            root,
            project,
            args.filter((arg) => arg !== '--empty'),
            { write: true, empty: args.includes('--empty') },
            connect,
        );
    return { root, path, read, exists, write, operations, hooks, generate };
}
