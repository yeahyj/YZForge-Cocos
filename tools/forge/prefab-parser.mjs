import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createDiagnostic } from './diagnostics.mjs';
import { decodeUuid } from './asset-metadata.mjs';
export { decodeUuid, encodeUuid, deterministicFileId, scanAssetMetadata } from './asset-metadata.mjs';
export { generateBindingClassSource, generateBundleAssetKeys } from './prefab-codegen.mjs';

export const DEFAULT_BIND_PREFIXES = Object.freeze({
    btn: 'cc.Button',
    lbl: 'cc.Label',
    spr: 'cc.Sprite',
    scroll: 'cc.ScrollView',
    edit: 'cc.EditBox',
    toggle: 'cc.Toggle',
    slider: 'cc.Slider',
    rich: 'cc.RichText',
    comp: 'CustomComponent',
    node: 'cc.Node',
    tmpl: 'cc.Node',
});

function deref(records, ref) {
    if (ref && typeof ref === 'object' && typeof ref.__id__ === 'number') {
        return records[ref.__id__] ?? null;
    }
    return ref;
}

function camelFromSnake(prefix, rawSuffix) {
    const parts = rawSuffix.split('_');
    const pascal = parts.map((seg) => seg[0].toUpperCase() + seg.slice(1)).join('');
    return `${prefix}${pascal}`;
}

/**
 * Read-only parser for Cocos Creator 3.8.8 `.prefab` files.
 * Supports inactive embedded templates, nested Prefab boundaries + root overrides, and Prefab variants.
 */
export async function parsePrefabBindings(prefabPath, options = {}) {
    const {
        root = process.cwd(),
        prefixes = DEFAULT_BIND_PREFIXES,
        explicitPaths = {},
        metaIndex = { byUuid: new Map(), scriptsByUuid: new Map() },
        prefabCache = new Map(),
    } = options;

    const diagnostics = [];
    const loadRecords = async (filePath) => {
        const key = resolve(filePath);
        if (prefabCache.has(key)) return prefabCache.get(key);
        const parsed = JSON.parse(await readFile(key, 'utf8'));
        prefabCache.set(key, parsed);
        return parsed;
    };

    const records = await loadRecords(prefabPath);
    if (!Array.isArray(records) || records.length < 2 || records[0]?.__type__ !== 'cc.Prefab') {
        diagnostics.push(
            createDiagnostic('FORGE_PREFAB_INVALID', 'Invalid Cocos 3.8 .prefab serialization root', {
                root,
                file: prefabPath,
                hint: 'Ensure the file is a valid Cocos Creator 3.8.8 JSON Prefab array.',
            }),
        );
        return { prefabName: basename(prefabPath, '.prefab'), fields: [], diagnostics, isVariant: false };
    }

    const prefabAsset = records[0];
    const rootNode = deref(records, prefabAsset.data);
    if (!rootNode) {
        diagnostics.push(
            createDiagnostic('FORGE_PREFAB_EMPTY', 'Prefab data root node is null', {
                root,
                file: prefabPath,
            }),
        );
        return {
            prefabName: prefabAsset._name || basename(prefabPath, '.prefab'),
            fields: [],
            diagnostics,
            isVariant: false,
        };
    }

    // Collect property overrides per fileId if this prefab contains cc.PrefabInstance records
    const collectOverridesByFileId = (recordList) => {
        const map = new Map();
        for (const rec of recordList) {
            if (rec?.__type__ !== 'cc.PrefabInstance') continue;
            for (const ovRef of rec.propertyOverrides ?? []) {
                const ov = deref(recordList, ovRef);
                const targetInfo = deref(recordList, ov?.targetInfo);
                const localId = targetInfo?.localID;
                if (Array.isArray(localId) && localId.length === 1 && Array.isArray(ov?.propertyPath)) {
                    const fid = localId[0];
                    if (!map.has(fid)) map.set(fid, []);
                    map.get(fid).push({ path: ov.propertyPath, value: ov.value });
                }
            }
        }
        return map;
    };

    const overridesByFileId = collectOverridesByFileId(records);
    const rootPrefabInfo = deref(records, rootNode._prefab);
    const rootInstance = deref(records, rootPrefabInfo?.instance);
    const isVariant = Boolean(rootInstance && rootPrefabInfo?.asset?.__uuid__);

    // If this prefab is a Variant of a base prefab, parse base prefab first and overlay variant overrides/removals!
    if (isVariant) {
        const baseUuid = decodeUuid(rootPrefabInfo.asset.__uuid__);
        const baseAsset = metaIndex.byUuid.get(baseUuid);
        if (!baseAsset) {
            diagnostics.push(
                createDiagnostic('FORGE_PREFAB_BASE_MISSING', `Variant base prefab UUID "${baseUuid}" not found`, {
                    root,
                    file: prefabPath,
                    hint: 'Ensure the base Prefab and its .meta exist in assets/.',
                }),
            );
            return {
                prefabName: prefabAsset._name || basename(prefabPath, '.prefab'),
                fields: [],
                diagnostics,
                isVariant: true,
            };
        }
        const baseResult = await parsePrefabBindings(baseAsset.sourcePath, options);
        diagnostics.push(...baseResult.diagnostics);

        const removedCompFileIds = new Set(
            (rootInstance.removedComponents ?? []).map((ref) => deref(records, ref)?.localID?.[0]).filter(Boolean),
        );

        const variantFields = [];
        for (const baseField of baseResult.fields) {
            if (baseField.compFileId && removedCompFileIds.has(baseField.compFileId)) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BIND_VARIANT_MISSING',
                        `Prefab variant removed bound component for field "${baseField.propName}" at "${baseField.nodePath}"`,
                        {
                            root,
                            file: prefabPath,
                            assetPath: baseField.nodePath,
                            hint: 'Restore the required component on the variant or remove the binding prefix from the base Prefab.',
                        },
                    ),
                );
                continue;
            }
            const nodeOverrides = baseField.nodeFileId ? overridesByFileId.get(baseField.nodeFileId) : undefined;
            const nameOverride = nodeOverrides?.find((o) => o.path.length === 1 && o.path[0] === '_name');
            if (nameOverride && nameOverride.value !== baseField.nodeName) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BIND_VARIANT_MISSING',
                        `Prefab variant renamed bound node "${baseField.nodeName}" -> "${String(nameOverride.value)}" breaking field "${baseField.propName}"`,
                        {
                            root,
                            file: prefabPath,
                            assetPath: baseField.nodePath,
                            hint: 'Keep bound node names identical between a base Prefab and its variants.',
                        },
                    ),
                );
                continue;
            }
            variantFields.push(baseField);
        }

        return {
            prefabName: prefabAsset._name || rootNode._name || basename(prefabPath, '.prefab'),
            fields: variantFields,
            diagnostics,
            isVariant: true,
        };
    }

    const fields = [];
    const seenProps = new Map();
    const nodesByPath = new Map();

    const inspectComponentType = (compRecord) => {
        const rawType = compRecord?.__type__ ?? '';
        if (rawType.startsWith('cc.')) {
            return { isBuiltin: true, typeName: rawType, tsType: rawType.slice(3), scriptInfo: null };
        }
        const decoded = decodeUuid(rawType);
        const scriptInfo = metaIndex.scriptsByUuid.get(decoded) ?? null;
        return {
            isBuiltin: false,
            typeName: scriptInfo?.ccclassName ?? rawType,
            tsType: scriptInfo?.exportedClass ?? 'ForgeComponent',
            scriptUuid: decoded,
            scriptInfo,
        };
    };

    const resolveNestedPrefabComponents = async (nestedAssetUuid) => {
        const decoded = decodeUuid(nestedAssetUuid);
        const entry = metaIndex.byUuid.get(decoded);
        if (!entry) return [];
        try {
            const childRecords = await loadRecords(entry.sourcePath);
            const childRoot = deref(childRecords, childRecords[0]?.data);
            return (childRoot?._components ?? []).map((ref) => deref(childRecords, ref)).filter(Boolean);
        } catch {
            return [];
        }
    };

    const visitNode = async (node, currentPath, isRoot = false) => {
        const prefabInfo = deref(records, node._prefab);
        const nodeFileId = prefabInfo?.fileId ?? '';
        const instanceRec = deref(records, prefabInfo?.instance);
        const isNestedPrefabRoot = !isRoot && Boolean(instanceRec && prefabInfo?.asset?.__uuid__);

        let effectiveName = node._name ?? '';
        let effectiveActive = node._active !== false;
        if (isNestedPrefabRoot && nodeFileId && overridesByFileId.has(nodeFileId)) {
            for (const ov of overridesByFileId.get(nodeFileId)) {
                if (ov.path.length === 1 && ov.path[0] === '_name' && typeof ov.value === 'string') {
                    effectiveName = ov.value;
                }
                if (ov.path.length === 1 && ov.path[0] === '_active' && typeof ov.value === 'boolean') {
                    effectiveActive = ov.value;
                }
            }
        }

        const nodePath = isRoot ? '' : currentPath ? `${currentPath}/${effectiveName}` : effectiveName;
        if (!nodesByPath.has(nodePath)) {
            nodesByPath.set(nodePath, { node, effectiveName, effectiveActive, nodeFileId });
        }

        const prefixMatch = /^([a-z]+)_([A-Za-z0-9_]+)$/.exec(effectiveName);
        if (!isRoot && prefixMatch && Object.hasOwn(prefixes, prefixMatch[1])) {
            const [, prefix, rawSuffix] = prefixMatch;
            if (!/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(rawSuffix)) {
                diagnostics.push(
                    createDiagnostic('FORGE_BIND_NAME_INVALID', `Invalid binding suffix on node "${effectiveName}"`, {
                        root,
                        file: prefabPath,
                        assetPath: nodePath,
                        hint: 'Use single underscores and start suffix with a letter (e.g. btn_buy_item).',
                    }),
                );
            } else {
                const propName = camelFromSnake(prefix, rawSuffix);
                if (seenProps.has(propName)) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_BIND_DUPLICATE',
                            `Duplicate bound property "${propName}" at "${nodePath}" (already bound at "${seenProps.get(propName)}")`,
                            {
                                root,
                                file: prefabPath,
                                assetPath: nodePath,
                                hint: 'Rename one of the conflicting nodes or supply an explicit disambiguated path.',
                            },
                        ),
                    );
                } else {
                    const expectedType = prefixes[prefix];
                    let compRecords = (node._components ?? []).map((ref) => deref(records, ref)).filter(Boolean);
                    if (isNestedPrefabRoot && compRecords.length === 0 && prefabInfo?.asset?.__uuid__) {
                        compRecords = await resolveNestedPrefabComponents(prefabInfo.asset.__uuid__);
                    }

                    if (expectedType === 'cc.Node') {
                        seenProps.set(propName, nodePath);
                        fields.push({
                            propName,
                            prefix,
                            kind: prefix === 'tmpl' ? 'template' : 'node',
                            componentType: 'cc.Node',
                            tsType: 'Node',
                            nodeName: effectiveName,
                            nodePath,
                            active: effectiveActive,
                            nodeFileId,
                            compFileId: null,
                        });
                    } else {
                        const analyzed = compRecords.map((comp) => ({
                            comp,
                            compFileId: deref(records, comp.__prefab)?.fileId ?? null,
                            info: inspectComponentType(comp),
                        }));
                        const matches =
                            expectedType === 'CustomComponent'
                                ? analyzed.filter((item) => !item.info.isBuiltin)
                                : analyzed.filter((item) => item.info.typeName === expectedType);

                        if (matches.length === 0) {
                            diagnostics.push(
                                createDiagnostic(
                                    'FORGE_BIND_COMPONENT_MISSING',
                                    `Node "${nodePath}" uses prefix "${prefix}_" but has no ${expectedType} component`,
                                    {
                                        root,
                                        file: prefabPath,
                                        assetPath: nodePath,
                                        hint: `Attach ${expectedType} on "${effectiveName}" in Creator or change its prefix to node_.`,
                                    },
                                ),
                            );
                        } else if (matches.length > 1) {
                            diagnostics.push(
                                createDiagnostic(
                                    'FORGE_BIND_AMBIGUOUS',
                                    `Node "${nodePath}" has ${matches.length} matching ${expectedType} components`,
                                    {
                                        root,
                                        file: prefabPath,
                                        assetPath: nodePath,
                                        hint: 'Keep a single component of the bound kind per prefixed node.',
                                    },
                                ),
                            );
                        } else {
                            const chosen = matches[0];
                            seenProps.set(propName, nodePath);
                            fields.push({
                                propName,
                                prefix,
                                kind: 'component',
                                componentType: chosen.info.typeName,
                                tsType: chosen.info.tsType,
                                scriptInfo: chosen.info.scriptInfo ?? undefined,
                                nodeName: effectiveName,
                                nodePath,
                                active: effectiveActive,
                                nodeFileId,
                                compFileId: chosen.compFileId,
                            });
                        }
                    }
                }
            }
        }

        // Stop recursion at nested Prefab roots AND embedded row templates (`tmpl_*`)!
        if (isNestedPrefabRoot || prefixMatch?.[1] === 'tmpl') {
            return;
        }

        for (const childRef of node._children ?? []) {
            const child = deref(records, childRef);
            if (child) {
                await visitNode(child, nodePath, false);
            }
        }
    };

    await visitNode(rootNode, '', true);

    for (const [propName, targetPath] of Object.entries(explicitPaths)) {
        if (seenProps.has(propName)) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BIND_DUPLICATE',
                    `Explicit binding "${propName}" duplicates an existing bound property`,
                    { root, file: prefabPath, assetPath: targetPath },
                ),
            );
            continue;
        }
        const hit = nodesByPath.get(targetPath);
        if (!hit) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BIND_PATH_MISSING',
                    `Explicit binding "${propName}" could not find node path "${targetPath}" (or crossed nested Prefab boundary)`,
                    {
                        root,
                        file: prefabPath,
                        assetPath: targetPath,
                        hint: 'Verify relative path from Prefab root without crossing into nested child Prefabs.',
                    },
                ),
            );
            continue;
        }
        seenProps.set(propName, targetPath);
        fields.push({
            propName,
            prefix: 'node',
            kind: 'node',
            componentType: 'cc.Node',
            tsType: 'Node',
            nodeName: hit.effectiveName,
            nodePath: targetPath,
            active: hit.effectiveActive,
            nodeFileId: hit.nodeFileId,
            compFileId: null,
        });
    }

    return {
        prefabName: prefabAsset._name || rootNode._name || basename(prefabPath, '.prefab'),
        fields,
        diagnostics,
        isVariant: false,
    };
}
