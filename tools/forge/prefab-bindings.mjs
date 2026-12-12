import { glob, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { decodeUuid } from './asset-metadata.mjs';
import { toPosixPath } from './diagnostics.mjs';
import { prefabTree, selectPrefabNode } from './prefab-graph.mjs';
import { resolveFieldType } from './view-components.mjs';

const prefixes = new Map(
    Object.entries({
        btn: 'Button',
        lbl: 'Label',
        spr: 'Sprite',
        node: 'Node',
        tmpl: 'Node',
        scroll: 'ScrollView',
        edit: 'EditBox',
        toggle: 'Toggle',
        slider: 'Slider',
        rich: 'RichText',
        progress: 'ProgressBar',
        spine: 'sp.Skeleton',
        dragon: 'dragonBones.ArmatureDisplay',
        comp: 'custom',
    }),
);

export async function readPrefabTrees(root, patterns, report) {
    const inputs = new Map();
    for await (const entry of glob(patterns, { cwd: root })) {
        const path = toPosixPath(entry),
            file = resolve(root, path);
        try {
            const [assetText, metaText] = await Promise.all([readFile(file, 'utf8'), readFile(file + '.meta', 'utf8')]);
            const records = JSON.parse(assetText);
            const uuid = JSON.parse(metaText).uuid;
            if (!uuid || inputs.has(uuid)) throw Error('Missing or duplicate asset UUID');
            if (
                records.some(
                    (raw) =>
                        Object.keys(raw).some((key) => key.startsWith('_bind')) ||
                        raw.propertyPath?.some((key) => typeof key === 'string' && key.startsWith('_bind')),
                )
            ) {
                report('FORGE_PREFAB_RETIRED_BINDING', 'Remove obsolete serialized binding fields in Creator', path);
            }
            inputs.set(uuid, { path, records });
        } catch (error) {
            report('FORGE_BINDING_ASSET_INVALID', error.message, path);
        }
    }
    const assets = [];
    for (const { path, records } of inputs.values()) {
        try {
            const tree = await prefabTree(records, (uuid) => inputs.get(uuid)?.records);
            if (!tree) throw Error('Missing serialized root');
            assets.push({ path, tree });
        } catch (error) {
            report('FORGE_PREFAB_BASE_MISSING', error.message, path);
        }
    }
    return assets.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

function fieldFor(node, path, target, components) {
    const split = node.name.indexOf('_');
    const prefix = node.name.slice(0, split);
    if (split < 0 || !prefixes.has(prefix)) return;
    const parts = node.name.slice(split + 1).split('_');
    if (parts.some((part) => !/^[a-zA-Z0-9]+$/.test(part))) throw Error('Invalid binding name "' + node.name + '"');
    const name = prefix + parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('');
    const attached = node.components.map((comp) => decodeUuid(comp.raw.__type__));
    let type = prefixes.get(prefix);
    if (type === 'custom') {
        const scripts = attached.map((uuid) => components.byUuid.get(uuid)).filter(Boolean);
        if (scripts.length !== 1) throw Error('comp_ requires exactly one attached project component');
        type = scripts[0].path;
    }
    const component = resolveFieldType(type, target, components);
    if (!component.typeOnly) {
        const hits = attached.filter((id) => components.accepts(id, component.serialized));
        if (hits.length !== 1) throw Error('Expected one ' + type + ' component, found ' + hits.length);
    }
    return { name, path, component };
}

function validateViewRoles(node, comp, owned, script, report) {
    const mask = comp.references.get('forgeMaskHost');
    if (comp.references.has('forgeMaskHost') && mask !== node) report('forgeMaskHost must reference the view root');
    for (const name of ['forgeContent', 'forgePanel']) {
        const role = comp.references.get(name);
        if (!comp.references.has(name) && !(name === 'forgePanel' && script.defaultTransition)) continue;
        if (!owned.has(role) || role === node)
            report(name + ' must reference a child of this view, separate from the mask host');
    }
}

// Each business view owns its subtree up to the root of a nested view.
function fieldsFor(instance, components, describe, report) {
    const { node, comp, script, asset } = instance;
    const fields = new Map(),
        indexes = new Map(),
        owned = new Set([node]);
    const target = script.path.slice(0, -3) + 'Binding.ts';
    function visit(child, path) {
        const nested = child.components.some((c) => describe(c)?.isView);
        if (!nested) owned.add(child);
        try {
            const field = fieldFor(child, path, target, components);
            if (field) {
                const hit = selectPrefabNode(node, path, indexes);
                if (hit.node !== child) throw Error(hit.problem ?? 'Path does not identify this node');
                if (fields.has(field.name))
                    throw Error('Duplicate field ' + field.name + ' also bound at ' + fields.get(field.name).path);
                fields.set(field.name, field);
            }
        } catch (error) {
            report('FORGE_PREFAB_BINDING_INVALID', script.name + ' at "' + path + '": ' + error.message, asset.path);
        }
        if (!nested) for (const next of child.children) visit(next, path + '/' + next.name);
    }
    for (const child of node.children) visit(child, child.name);
    validateViewRoles(node, comp, owned, script, (message) =>
        report('FORGE_PREFAB_ROLE_INVALID', script.name + '.' + message, asset.path),
    );
    return fields;
}

export function discoverViews(assets, components, metrics, report) {
    const describe = (comp) => components.byUuid.get(decodeUuid(comp.raw.__type__));
    const byScript = new Map(),
        views = new Map();
    for (const asset of assets) {
        const queue = [asset.tree];
        for (const node of queue) {
            queue.push(...node.children);
            for (const comp of node.components) {
                const script = describe(comp);
                if (!script) continue;
                metrics.components++;
                if (!script.isView || !components.authored.has(script.path)) continue;
                const instances = byScript.get(script.path) ?? [];
                instances.push({ node, comp, script, asset });
                byScript.set(script.path, instances);
            }
        }
    }
    for (const script of components.byFile.values()) {
        if (!script.isView || !components.authored.has(script.path)) continue;
        const instances = byScript.get(script.path) ?? [];
        const roots = instances.filter(({ node, asset }) => node === asset.tree && asset.path.endsWith('.prefab'));
        const primary = roots.find(({ node }) => !node.instanceId) ?? roots[0];
        if (!primary) {
            report(
                'FORGE_PREFAB_VIEW_ROOT',
                'Attach ' + script.name + ' to its source Prefab root',
                instances[0]?.asset.path ?? script.path,
            );
            continue;
        }
        if (!script.registered || components.byName.get(script.registered)?.length !== 1) {
            report(
                'FORGE_BINDING_COMPONENT',
                'View requires a unique @ccclass registration for ' + script.name,
                script.path,
            );
            continue;
        }
        const fields = fieldsFor(primary, components, describe, report);
        views.set(script.path, {
            target: script.path.slice(0, -3) + 'Binding.ts',
            className: script.name + 'Binding',
            prefabs: roots.map(({ asset }) => asset.path),
            fields: [...fields.values()].sort((a, b) => a.name.localeCompare(b.name, 'en')),
        });
        metrics.authoredViewRoles += roots.length;
        for (const instance of instances) {
            metrics.paths += fields.size;
            if (instance === primary) continue;
            const actual = fieldsFor(instance, components, describe, report);
            for (const name of new Set([...fields.keys(), ...actual.keys()])) {
                const expected = fields.get(name),
                    field = actual.get(name);
                if (
                    expected &&
                    field &&
                    expected.path === field.path &&
                    (expected.component.serialized === field.component.serialized ||
                        (field.component.serialized &&
                            expected.component.serialized &&
                            components.accepts(field.component.serialized, expected.component.serialized)))
                )
                    continue;
                report(
                    'FORGE_PREFAB_BINDING_MISMATCH',
                    script.name +
                        '.' +
                        name +
                        ' differs from ' +
                        primary.asset.path +
                        ' (' +
                        (expected?.path ?? 'absent') +
                        ' → ' +
                        (field?.path ?? 'absent') +
                        ')',
                    instance.asset.path,
                );
            }
        }
    }
    return views;
}
