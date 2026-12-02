import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { deterministicFileId, encodeUuid } from './prefab-parser.mjs';

/**
 * Compiles a validated `.ui.json` blueprint into Cocos Creator 3.8.8 `.prefab` records + `.prefab.meta`.
 */
export function compileBlueprintToPrefab(blueprint) {
    if (blueprint.owner === 'creator') {
        throw Object.assign(new Error(`Blueprint "${blueprint.name}" has been handed off to Creator`), {
            code: 'FORGE_BLUEPRINT_HANDED_OFF',
        });
    }

    const records = [];
    const append = (obj) => {
        const id = records.length;
        records.push(obj);
        return id;
    };

    const prefabId = append({
        __type__: 'cc.Prefab',
        _name: blueprint.name,
        _objFlags: 0,
        __editorExtras__: {},
        _native: '',
        data: { __id__: 1 },
        optimizationPolicy: 0,
        persistent: false,
    });

    // Variant prefab compilation
    if (blueprint.variantOf) {
        const rootNodeId = append({
            __type__: 'cc.Node',
            _name: blueprint.name,
            _objFlags: 0,
            __editorExtras__: {},
            _parent: null,
            _children: [],
            _active: true,
            _components: [],
            _prefab: null,
            _lpos: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
            _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
            _lscale: { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 },
            _mobility: 0,
            _layer: 33554432,
            _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
            _id: '',
        });

        const instanceFileId = deterministicFileId(`${blueprint.assetUuid}:variant-instance`);
        const infoFileId = blueprint.variantOf.rootFileId ?? deterministicFileId(`${blueprint.assetUuid}:variant-info`);
        const overrideIds = [];

        for (const ov of blueprint.variantOf.overrides ?? []) {
            const targetInfoId = append({
                __type__: 'cc.TargetInfo',
                localID: [ov.targetFileId],
            });
            const ovId = append({
                __type__: 'CCPropertyOverrideInfo',
                targetInfo: { __id__: targetInfoId },
                propertyPath: ov.propertyPath,
                value: ov.value,
            });
            overrideIds.push({ __id__: ovId });
        }

        const instanceId = append({
            __type__: 'cc.PrefabInstance',
            fileId: instanceFileId,
            prefabRootNode: null,
            mountedChildren: [],
            mountedComponents: [],
            propertyOverrides: overrideIds,
            removedComponents: [],
        });

        const prefabInfoId = append({
            __type__: 'cc.PrefabInfo',
            root: { __id__: rootNodeId },
            asset: {
                __uuid__: blueprint.variantOf.basePrefabUuid,
                __expectedType__: 'cc.Prefab',
            },
            fileId: infoFileId,
            instance: { __id__: instanceId },
            targetOverrides: null,
            nestedPrefabInstanceRoots: [{ __id__: rootNodeId }],
        });

        records[rootNodeId]._prefab = { __id__: prefabInfoId };

        return {
            records,
            meta: buildPrefabMeta(blueprint.assetUuid, blueprint.name),
        };
    }

    const nestedInstanceRootRefs = [];

    const emitNode = (spec, parentId, rootRefHolder) => {
        const pos = spec.position ?? { x: 0, y: 0, z: 0 };
        const scale = spec.scale ?? { x: 1, y: 1, z: 1 };

        // Nested Prefab instance node
        if (spec.nestedPrefab) {
            const nodeId = append({
                __type__: 'cc.Node',
                _name: spec.name,
                _objFlags: 0,
                __editorExtras__: {},
                _parent: parentId === null ? null : { __id__: parentId },
                _children: [],
                _active: spec.active !== false,
                _components: [],
                _prefab: null,
                _lpos: { __type__: 'cc.Vec3', x: pos.x ?? 0, y: pos.y ?? 0, z: pos.z ?? 0 },
                _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
                _lscale: { __type__: 'cc.Vec3', x: scale.x ?? 1, y: scale.y ?? 1, z: scale.z ?? 1 },
                _mobility: 0,
                _layer: 33554432,
                _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _id: '',
            });

            const childRootFileId =
                spec.nestedPrefab.childRootFileId ?? deterministicFileId(`${spec.nestedPrefab.prefabUuid}:root`);
            const instFileId = deterministicFileId(`${blueprint.assetUuid}:${spec.id}:instance`);
            const targetInfoId = append({
                __type__: 'cc.TargetInfo',
                localID: [childRootFileId],
            });
            const nameOvId = append({
                __type__: 'CCPropertyOverrideInfo',
                targetInfo: { __id__: targetInfoId },
                propertyPath: ['_name'],
                value: spec.name,
            });
            const posOvId = append({
                __type__: 'CCPropertyOverrideInfo',
                targetInfo: { __id__: targetInfoId },
                propertyPath: ['_lpos'],
                value: { __type__: 'cc.Vec3', x: pos.x ?? 0, y: pos.y ?? 0, z: pos.z ?? 0 },
            });
            const extraOvIds = [{ __id__: nameOvId }, { __id__: posOvId }];
            for (const ov of spec.nestedPrefab.overrides ?? []) {
                const tId = append({
                    __type__: 'cc.TargetInfo',
                    localID: [ov.targetFileId ?? childRootFileId],
                });
                const oId = append({
                    __type__: 'CCPropertyOverrideInfo',
                    targetInfo: { __id__: tId },
                    propertyPath: ov.propertyPath,
                    value: ov.value,
                });
                extraOvIds.push({ __id__: oId });
            }

            const instId = append({
                __type__: 'cc.PrefabInstance',
                fileId: instFileId,
                prefabRootNode: { __id__: rootRefHolder.id },
                mountedChildren: [],
                mountedComponents: [],
                propertyOverrides: extraOvIds,
                removedComponents: [],
            });
            const infoId = append({
                __type__: 'cc.PrefabInfo',
                root: { __id__: nodeId },
                asset: {
                    __uuid__: spec.nestedPrefab.prefabUuid,
                    __expectedType__: 'cc.Prefab',
                },
                fileId: childRootFileId,
                instance: { __id__: instId },
                targetOverrides: null,
            });
            records[nodeId]._prefab = { __id__: infoId };
            nestedInstanceRootRefs.push({ __id__: nodeId });
            return nodeId;
        }

        const nodeId = append({
            __type__: 'cc.Node',
            _name: spec.name,
            _objFlags: 0,
            __editorExtras__: {},
            _parent: parentId === null ? null : { __id__: parentId },
            _children: [],
            _active: spec.active !== false,
            _components: [],
            _prefab: null,
            _lpos: { __type__: 'cc.Vec3', x: pos.x ?? 0, y: pos.y ?? 0, z: pos.z ?? 0 },
            _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
            _lscale: { __type__: 'cc.Vec3', x: scale.x ?? 1, y: scale.y ?? 1, z: scale.z ?? 1 },
            _mobility: 0,
            _layer: 33554432,
            _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
            _id: '',
        });

        if (parentId === null) {
            rootRefHolder.id = nodeId;
        }

        const childRefs = [];
        for (const childSpec of spec.children ?? []) {
            const childId = emitNode(childSpec, nodeId, rootRefHolder);
            childRefs.push({ __id__: childId });
        }
        records[nodeId]._children = childRefs;

        // Always emit cc.UITransform first for 2D UI nodes
        const size = spec.size ?? { width: 100, height: 100 };
        const anchor = spec.anchor ?? { x: 0.5, y: 0.5 };
        const compRefs = [];

        const uiTransformId = append({
            __type__: 'cc.UITransform',
            _name: '',
            _objFlags: 0,
            __editorExtras__: {},
            node: { __id__: nodeId },
            _enabled: true,
            __prefab: null,
            _contentSize: { __type__: 'cc.Size', width: size.width, height: size.height },
            _anchorPoint: { __type__: 'cc.Vec2', x: anchor.x, y: anchor.y },
            _id: '',
        });
        const uiTransformInfoId = append({
            __type__: 'cc.CompPrefabInfo',
            fileId: deterministicFileId(`${blueprint.assetUuid}:${spec.id}:UITransform`),
        });
        records[uiTransformId].__prefab = { __id__: uiTransformInfoId };
        compRefs.push({ __id__: uiTransformId });

        for (const compSpec of spec.components ?? []) {
            if (compSpec.type === 'cc.UITransform') continue;
            const serializedType = compSpec.type === 'CustomScript' ? encodeUuid(compSpec.scriptUuid) : compSpec.type;
            const compObj = {
                __type__: serializedType,
                _name: '',
                _objFlags: 0,
                __editorExtras__: {},
                node: { __id__: nodeId },
                _enabled: compSpec.enabled !== false,
                __prefab: null,
                ...(compSpec.properties ?? {}),
                _id: '',
            };
            if (compSpec.type === 'cc.Sprite') {
                compObj._spriteFrame = compSpec.spriteFrameUuid
                    ? { __uuid__: compSpec.spriteFrameUuid, __expectedType__: 'cc.SpriteFrame' }
                    : null;
            }
            if (compSpec.type === 'cc.Label') {
                compObj._string = compSpec.text ?? '';
                compObj._fontSize = compSpec.fontSize ?? 28;
            }
            const compId = append(compObj);
            const compInfoId = append({
                __type__: 'cc.CompPrefabInfo',
                fileId: deterministicFileId(`${blueprint.assetUuid}:${compSpec.id}`),
            });
            records[compId].__prefab = { __id__: compInfoId };
            compRefs.push({ __id__: compId });
        }

        records[nodeId]._components = compRefs;

        const nodeFileId = deterministicFileId(`${blueprint.assetUuid}:${spec.id}`);
        const nodeInfoId = append({
            __type__: 'cc.PrefabInfo',
            root: { __id__: rootRefHolder.id },
            asset: { __id__: prefabId },
            fileId: nodeFileId,
            instance: null,
            targetOverrides: null,
            ...(parentId === null
                ? {
                      nestedPrefabInstanceRoots: nestedInstanceRootRefs.length > 0 ? nestedInstanceRootRefs : null,
                  }
                : {}),
        });
        records[nodeId]._prefab = { __id__: nodeInfoId };
        return nodeId;
    };

    const holder = { id: 1 };
    emitNode(blueprint.root, null, holder);

    return {
        records,
        meta: buildPrefabMeta(blueprint.assetUuid, blueprint.name),
    };
}

function buildPrefabMeta(uuid, syncNodeName) {
    return {
        ver: '1.1.50',
        importer: 'prefab',
        imported: true,
        uuid,
        files: ['.json'],
        subMetas: {},
        userData: {
            syncNodeName,
        },
    };
}
/**
 * Convenience helper to write a compiled blueprint cleanly to disk.
 */
export async function emitBlueprintFiles(blueprint, targetPrefabPath) {
    const compiled = compileBlueprintToPrefab(blueprint);
    await mkdir(dirname(targetPrefabPath), { recursive: true });
    await writeFile(targetPrefabPath, JSON.stringify(compiled.records, null, 2) + '\n');
    await writeFile(`${targetPrefabPath}.meta`, JSON.stringify(compiled.meta, null, 2) + '\n');
    return compiled;
}
