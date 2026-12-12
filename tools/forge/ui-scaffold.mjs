import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCliReport, createDiagnostic } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { createClient } from './mcp.mjs';
import { compileViewBindings, renderViewBinding } from './view-bindings.mjs';

export async function execute(client, context, code, args) {
    const { data } = await client.call('execute_javascript', { context, code, args });
    if (data?.ok === false) throw Error(data.error?.message ?? JSON.stringify(data));
    return data?.result ?? data;
}

export async function createAsset(client, path, source) {
    return execute(
        client,
        'editor',
        `async function run({args}) {
        if (await Editor.Message.request('asset-db','query-asset-info',args.url)) throw Error('Asset already exists: '+args.url);
        const info = await Editor.Message.request('asset-db','create-asset',args.url,args.source,{overwrite:false,rename:false});
        if (!info?.uuid || info.url!==args.url) throw Error('Cannot create '+args.url);
        return info.uuid;
    }`,
        { url: 'db://' + path, source },
    );
}

/** Work on a detached node. The open scene, existing prefabs and their file IDs belong to the artist. */
export async function serializeViewPrefab(client, view, controls = []) {
    let serialized;
    const end = Date.now() + 20000;
    do {
        serialized = await execute(
            client,
            'scene',
            `function run({args}){
            const View=cc.js.getClassByName(args.registeredName);
            if(!View) return null;
            const root=new cc.Node(args.className), prefab=new cc.Prefab();
            try {
                root.layer=cc.Layers.Enum.UI_2D;
                root.addComponent(cc.UITransform).setContentSize(960,540);
                const component=root.addComponent(View);
                const panel=new cc.Node('Panel');
                panel.layer=root.layer;
                root.addChild(panel);
                panel.addComponent(cc.UITransform).setContentSize(600,400);
                component.forgePanel=panel;
                if(args.controls.length) {
                    component.forgeMaskHost=root;
                    component.forgeContent=panel;
                }
                for(const control of args.controls) {
                    const child=new cc.Node(control.node);
                    child.layer=root.layer;
                    panel.addChild(child);
                    child.setPosition(control.x,control.y,0);
                    const button=control.type==='Button';
                    const width=button ? 180 : 520;
                    child.addComponent(cc.UITransform).setContentSize(width,72);
                    let caption=child;
                    if(button){
                        child.addComponent(cc.Button).transition=cc.Button.Transition.NONE;
                        caption=new cc.Node('Caption');
                        caption.layer=root.layer;
                        child.addChild(caption);
                        caption.addComponent(cc.UITransform).setContentSize(width,72);
                    }
                    const label=caption.addComponent(cc.Label);
                    label.fontSize=32;
                    label.lineHeight=44;
                    label.overflow=cc.Label.Overflow.SHRINK;
                    label.string=control.text;
                    if(button) label.color=new cc.Color(110,213,255,255);
                }
                prefab.name=args.className;
                prefab.data=root;
                EditorExtends.PrefabUtils.addPrefabInfo(root,root,prefab);
                return EditorExtends.serialize(prefab);
            } finally {root.destroy();prefab.destroy();}
        }`,
            { className: view.className, registeredName: view.registeredName, controls },
        );
        if (typeof serialized === 'string') break;
        await delay(250);
    } while (Date.now() < end);
    if (typeof serialized !== 'string') throw Error('Creator has not compiled ' + view.registeredName);
    return serialized;
}

export async function createViewPrefab(client, view) {
    return createAsset(client, view.prefab, await serializeViewPrefab(client, view));
}

export async function scaffoldView(root, project, id) {
    const client = createClient(root);
    const fail = (message) => createCliReport('ui-scaffold', [createDiagnostic('FORGE_UI_SCAFFOLD', message)]);
    await execute(
        client,
        'editor',
        "async function run(){await Editor.Message.request('asset-db','refresh-asset','db://assets');return true;}",
        {},
    );
    const audit = await auditGameBindings(root, project.gameBindings, undefined, project.layout);
    const view = audit.declarations.get(id);
    if (!view?.prefab || !view.className || !view.registeredName || !view.binding)
        return fail('Declare the view, its Prefab key and its decorated component before scaffolding ' + id);
    const bundles = Object.keys(project.layout.resourceBundles);
    if (
        !bundles.some((dir) => view.prefab.startsWith(dir + '/')) ||
        view.prefab.includes('\\') ||
        view.prefab.split('/').some((p) => !p || p === '..' || p === '.')
    )
        return fail('Invalid prefab destination');
    if (audit.diagnostics.some((d) => d.code === 'FORGE_UI_DUPLICATE_VIEW'))
        return fail('Resolve duplicate ViewKey declarations before scaffolding');
    const existing = existsSync(resolve(root, view.prefab));
    if (
        existing &&
        audit.diagnostics.some(
            (d) => d.code === 'FORGE_PREFAB_VIEW_ROOT' && (d.file === view.source || d.assetPath === view.prefab),
        )
    )
        return fail('Existing Prefab root does not match ' + view.registeredName);
    if (!existing) {
        if (!existsSync(resolve(root, view.binding))) {
            const className = view.className + 'Binding';
            const source = await formatWithPrettier(
                renderViewBinding({ className, fields: [] }),
                resolve(root, view.binding),
            );
            await createAsset(client, view.binding, source);
        }
        await createViewPrefab(client, view);
    }
    const bindings = await compileViewBindings(root, project.gameBindings, { write: true });
    return createCliReport('ui-scaffold', bindings.diagnostics, {
        view: id,
        prefab: view.prefab,
        created: !existing,
        binding: view.binding,
    });
}
