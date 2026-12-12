import { decodeUuid } from './asset-metadata.mjs';

const deref = (records, ref) => (ref?.__id__ === undefined ? ref : records[ref.__id__]);

/** Reuse sibling indexes only while checking one fully expanded, immutable view instance. */
export function selectPrefabNode(root, path, indexes = new Map()) {
    let node = root;
    if (path)
        for (const segment of path.split('/')) {
            let siblings = indexes.get(node);
            if (!siblings) {
                siblings = new Map();
                for (const child of node.children) {
                    const name = child.name;
                    siblings.set(name, siblings.has(name) ? null : child);
                }
                indexes.set(node, siblings);
            }
            node = siblings.get(segment);
            if (!node)
                return { problem: (node === null ? 'ambiguous sibling' : 'missing node') + ' "' + segment + '"' };
        }
    return { node };
}

export async function prefabTree(records, loadPrefab, ancestors = new Set()) {
    if (ancestors.has(records)) throw Error('Cyclic nested prefab reference');
    const parents = new Set(ancestors).add(records);
    const rootRecord = deref(records, records[0]?.data ?? records[0]?.scene);
    if (!rootRecord) return null;

    // Serialized indices are local to one expansion. Two instances of the same asset own distinct nodes.
    const objects = new Map();
    const expanded = new Set();
    const components = [];
    const propertyRefs = [];
    const targetRefs = [];
    function component(raw) {
        const comp = { raw, fileId: deref(records, raw.__prefab)?.fileId ?? '', references: new Map() };
        objects.set(raw, comp);
        components.push(comp);
        return comp;
    }
    async function expand(raw) {
        if (!raw) throw Error('Missing node in serialized hierarchy');
        if (expanded.has(raw)) throw Error('Repeated or cyclic node in serialized hierarchy: ' + raw._name);
        expanded.add(raw);
        const info = deref(records, raw._prefab);
        for (const ref of info?.targetOverrides ?? []) targetRefs.push(deref(records, ref));
        const instance = deref(records, info?.instance);
        const uuid = info?.asset?.__uuid__;
        if (instance && uuid) {
            const source = await loadPrefab(decodeUuid(uuid));
            if (!source) throw Error('Missing nested prefab ' + uuid);
            const tree = await prefabTree(source, loadPrefab, parents);
            if (!tree) throw Error('Empty nested prefab ' + uuid);
            const targets = new Map();
            function index(node, path, isRoot) {
                const scope = !isRoot && node.instanceId ? [...path, node.instanceId] : path;
                if (node.fileId) targets.set(JSON.stringify([...scope, node.fileId]), node);
                for (const comp of node.components)
                    if (comp.fileId) targets.set(JSON.stringify([...scope, comp.fileId]), { node, comp });
                for (const child of node.children) index(child, scope, false);
            }
            index(tree, [], true);
            const lookup = (ref) => targets.get(JSON.stringify(deref(records, ref)?.localID));
            for (const ref of instance.removedComponents ?? []) {
                const hit = lookup(ref);
                if (hit?.comp) hit.node.components = hit.node.components.filter((c) => c !== hit.comp);
            }
            for (const ref of instance.mountedChildren ?? []) {
                const mount = deref(records, ref),
                    target = lookup(mount.targetInfo);
                if (target?.children)
                    for (const child of mount.nodes) target.children.push(await expand(deref(records, child)));
            }
            for (const ref of instance.mountedComponents ?? []) {
                const mount = deref(records, ref),
                    target = lookup(mount.targetInfo);
                if (target?.components)
                    for (const comp of mount.components) target.components.push(component(deref(records, comp)));
            }
            for (const ref of instance.propertyOverrides ?? []) {
                const override = deref(records, ref),
                    target = lookup(override.targetInfo);
                if (!target || override.propertyPath?.length !== 1) continue;
                const [field] = override.propertyPath;
                if (target.comp) propertyRefs.push({ comp: target.comp, field, value: override.value });
                else if (field === '_name') target.name = override.value;
            }
            tree.instanceId = instance.fileId ?? '';
            tree.targets = targets;
            objects.set(raw, tree);
            return tree;
        }
        const node = {
            name: raw._name ?? '',
            fileId: info?.fileId ?? '',
            instanceId: '',
            components: (raw._components ?? []).map((r) => component(deref(records, r))),
            children: await Promise.all((raw._children ?? []).map((r) => expand(deref(records, r)))),
        };
        objects.set(raw, node);
        return node;
    }
    const tree = await expand(rootRecord);
    const object = (ref) => objects.get(deref(records, ref));
    for (const comp of components) {
        for (const [field, ref] of Object.entries(comp.raw)) {
            if (ref?.__id__ !== undefined) comp.references.set(field, object(ref));
        }
    }
    for (const { comp, field, value } of propertyRefs) {
        if (value == null) comp.references.delete(field);
        else comp.references.set(field, object(value));
    }
    const indexed = (ref, info) => {
        const root = object(ref);
        if (!info) return root;
        const hit = root?.targets?.get(JSON.stringify(deref(records, info)?.localID));
        return hit?.comp ?? hit;
    };
    for (const override of targetRefs) {
        if (override.propertyPath?.length !== 1) continue;
        const source = indexed(override.source, override.sourceInfo);
        const target = indexed(override.target, override.targetInfo);
        if (source?.references) source.references.set(override.propertyPath[0], target);
    }
    return tree;
}
