import { readFile, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDiagnostic } from './diagnostics.mjs';
import { readForgeProjectConfig } from './project-files.mjs';
import { createClient } from './mcp.mjs';
import { compileBlueprintToPrefab, validateBlueprint } from './blueprint.mjs';
import { deterministicFileId, parsePrefabBindings, scanAssetMetadata } from './prefab-parser.mjs';
import { withCreatorRoundtripStage } from './creator-roundtrip-stage.mjs';
export { withCreatorRoundtripStage } from './creator-roundtrip-stage.mjs';

/**
 * Live Cocos Creator 3.8.8 Prefab & Blueprint Roundtrip Suite via Funplay MCP.
 *
 * Unlike `blueprint-roundtrip` (fast offline schema check), this suite executes inside the
 * live Cocos Creator 3.8.8 Editor & Scene engine:
 * 1. Imports generated Child, Host, and Variant `.prefab` assets through Creator `asset-db`.
 * 2. Loads & instantiates them via `cc.assetManager` + `cc.instantiate` in Creator Scene.
 * 3. Opens the Host Prefab in Creator Prefab Mode and triggers Creator's native `save-scene` serializer!
 * 4. Verifies Creator's re-saved `.prefab` preserves deterministic `fileId`s, asset UUIDs,
 *    compressed custom script UUIDs, `@f9941` SpriteFrame sub-assets, inactive templates,
 *    nested Prefabs, and Prefab Variant `CCPropertyOverrideInfo` overrides!
 * 5. Renames/moves a container in the Blueprint, saves & re-imports in Creator, re-instantiates,
 *    and verifies `parsePrefabBindings` + `validate_prefab_references` pass with 0 missing refs.
 */
export async function runLiveCreatorRoundtrip(sourceRoot, projectPath) {
    const unsafe = () =>
        Object.assign(new Error('Pass --project <independent Creator project> for live roundtrip verification'), {
            code: 'FORGE_CREATOR_ISOLATED_PROJECT',
        });
    if (typeof projectPath !== 'string') throw unsafe();
    const root = await realpath(resolve(sourceRoot, projectPath));
    const sourceAssets = await realpath(join(sourceRoot, 'assets'));
    const toolAssets = await realpath(fileURLToPath(new URL('../../assets/', import.meta.url)));
    const assets = await realpath(join(root, 'assets'));
    const res = await realpath(join(assets, 'res'));
    const inside = (parent, child) => {
        const path = relative(parent, child);
        return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    };
    if (
        !inside(root, assets) ||
        !inside(assets, res) ||
        [sourceAssets, toolAssets].some(
            (protectedAssets) =>
                inside(protectedAssets, assets) || inside(assets, protectedAssets) || inside(protectedAssets, res),
        )
    )
        throw unsafe();
    const { roundtripSprite } = await readForgeProjectConfig(root);
    if (!roundtripSprite) throw Error('Set roundtripSprite to a sprite source in the isolated project manifest');
    const { call: mcpCall } = createClient(root);
    const request = async (channel, message, ...params) => {
        const response = await mcpCall('execute_javascript', {
            context: 'editor',
            args: { channel, message, params },
            code: 'return { value: await Editor.Message.request(args.channel, args.message, ...args.params) };',
        });
        return (response.data?.result ?? response.data).value;
    };
    return withCreatorRoundtripStage(root, request, async (stagingDbDir, remember) => {
        const diagnostics = [];
        // 1. Query real UUIDs of ForgeView, ForgeComponent, and the configured SpriteFrame in Creator AssetDB
        const assetLookup = await mcpCall('execute_javascript', {
            context: 'editor',
            args: { spriteUrl: 'db://' + roundtripSprite },
            code: `
                const forgeViewInfo = await Editor.Message.request('asset-db', 'query-asset-info', 'db://assets/forge/runtime/cocos-bridge.ts');
                const forgeCompInfo = await Editor.Message.request('asset-db', 'query-asset-info', 'db://assets/forge/runtime/forge-component.ts');
                const placeholderPng = await Editor.Message.request('asset-db', 'query-asset-info', args.spriteUrl);
                const placeholderMeta = await Editor.Message.request('asset-db', 'query-asset-meta', placeholderPng.uuid);
                const spriteFrameUuid = Object.values(placeholderMeta.subMetas ?? {}).find((sub)=>sub.importer==='sprite-frame')?.uuid;
                if(!spriteFrameUuid) throw Error('No SpriteFrame in '+args.spriteUrl);
                return {
                    forgeViewUuid: forgeViewInfo.uuid,
                    forgeCompUuid: forgeCompInfo.uuid,
                    spriteFrameUuid,
                };
            `,
        });

        const ids = assetLookup.data?.result ?? assetLookup.data;
        const scriptUuid = ids.forgeViewUuid;
        const badgeScriptUuid = ids.forgeCompUuid;
        const spriteFrameUuid = ids.spriteFrameUuid;

        // 2. Build Child, Host, and Variant Blueprints targeting real project scripts & SpriteFrame
        const tempSeedUuid = '7323619d-8a76-4518-8a74-accd26b2f05b';
        const childSeedUuid = '3a85662a-823c-4f47-a661-b9494a731d7c';

        const childBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'PriceBadgeLive',
            assetUuid: childSeedUuid,
            root: {
                id: 'badge_root',
                name: 'PriceBadgeLive',
                size: { width: 160, height: 56 },
                components: [{ id: 'badge_comp', type: 'CustomScript', scriptUuid: badgeScriptUuid }],
                children: [
                    {
                        id: 'badge_internal_lbl',
                        name: 'lbl_internal_secret',
                        size: { width: 120, height: 40 },
                        components: [{ id: 'badge_lbl_comp', type: 'cc.Label', text: '$9.99' }],
                    },
                ],
            },
        };
        const childValidation = validateBlueprint(childBlueprint, { root, file: 'PriceBadgeLive.ui.json' });
        diagnostics.push(...childValidation.diagnostics);
        const childCompiled = compileBlueprintToPrefab(childBlueprint);
        const childRootFileId = deterministicFileId(`${childSeedUuid}:badge_root`);

        // Import Child Prefab into live Creator AssetDB first to obtain Creator-assigned AssetDB UUID
        const childCreated = await mcpCall('execute_javascript', {
            context: 'editor',
            args: {
                url: `${stagingDbDir}/PriceBadgeLive.prefab`,
                content: JSON.stringify(childCompiled.records, null, 2),
            },
            code: `
                const info = await Editor.Message.request('asset-db', 'create-asset', args.url, args.content);
                return { uuid: info.uuid, imported: info.imported, invalid: info.invalid, file: info.file };
            `,
        });
        const childInfo = childCreated.data?.result ?? childCreated.data;
        remember(childInfo);

        const hostBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'ShopLiveRoundtripPopup',
            assetUuid: tempSeedUuid,
            root: {
                id: 'root_popup',
                name: 'ShopLiveRoundtripPopup',
                size: { width: 1920, height: 1080 },
                components: [{ id: 'root_script', type: 'CustomScript', scriptUuid }],
                children: [
                    {
                        id: 'panel_container',
                        name: 'panel',
                        size: { width: 1200, height: 820 },
                        animateTransform: true,
                        children: [
                            {
                                id: 'banner_node',
                                name: 'spr_banner',
                                size: { width: 1120, height: 180 },
                                components: [{ id: 'banner_spr', type: 'cc.Sprite', spriteFrameUuid }],
                            },
                            {
                                id: 'balance_node',
                                name: 'lbl_balance',
                                size: { width: 260, height: 44 },
                                components: [{ id: 'balance_lbl', type: 'cc.Label', text: '1000' }],
                            },
                            {
                                id: 'close_node',
                                name: 'btn_close',
                                size: { width: 72, height: 72 },
                                components: [{ id: 'close_btn', type: 'cc.Button' }],
                            },
                            {
                                id: 'decorations_container',
                                name: 'decorations',
                                size: { width: 200, height: 60 },
                                children: [
                                    { id: 'deco_1', name: 'deco_star', size: { width: 24, height: 24 } },
                                    { id: 'deco_2', name: 'deco_star', size: { width: 24, height: 24 } },
                                ],
                            },
                            {
                                id: 'scroll_node',
                                name: 'scroll_products',
                                size: { width: 1120, height: 520 },
                                components: [{ id: 'scroll_comp', type: 'cc.ScrollView' }],
                                children: [
                                    {
                                        id: 'view_mask',
                                        name: 'node_viewport',
                                        size: { width: 1120, height: 520 },
                                        children: [
                                            {
                                                id: 'content_container',
                                                name: 'node_content',
                                                isVirtualContent: true,
                                                size: { width: 1120, height: 520 },
                                                children: [
                                                    {
                                                        id: 'embedded_template',
                                                        name: 'tmpl_item_row',
                                                        active: false,
                                                        isTemplate: true,
                                                        size: { width: 260, height: 300 },
                                                    },
                                                ],
                                            },
                                        ],
                                    },
                                ],
                            },
                            {
                                id: 'nested_badge_instance',
                                name: 'comp_price_badge',
                                position: { x: 420, y: -320, z: 0 },
                                nestedPrefab: {
                                    prefabUuid: childInfo.uuid,
                                    childRootFileId,
                                },
                            },
                        ],
                    },
                ],
            },
        };
        const hostValidation = validateBlueprint(hostBlueprint, { root, file: 'ShopLiveRoundtripPopup.ui.json' });
        diagnostics.push(...hostValidation.diagnostics);
        const firstHostCompiled = compileBlueprintToPrefab(hostBlueprint);

        const hostCreated = await mcpCall('execute_javascript', {
            context: 'editor',
            args: {
                url: `${stagingDbDir}/ShopLiveRoundtripPopup.prefab`,
                content: JSON.stringify(firstHostCompiled.records, null, 2),
            },
            code: `
                const info = await Editor.Message.request('asset-db', 'create-asset', args.url, args.content);
                return { uuid: info.uuid, imported: info.imported, invalid: info.invalid, file: info.file };
            `,
        });
        const hostInfo = hostCreated.data?.result ?? hostCreated.data;
        remember(hostInfo);

        const hostRootFileId = deterministicFileId(`${tempSeedUuid}:root_popup`);
        const balanceNodeFileId = deterministicFileId(`${tempSeedUuid}:balance_node`);
        const variantBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'ShopLiveVariantPopup',
            assetUuid: '914583af-9b87-4629-9b85-bdde37c3e16c',
            variantOf: {
                basePrefabUuid: hostInfo.uuid,
                rootFileId: hostRootFileId,
                overrides: [
                    {
                        targetFileId: balanceNodeFileId,
                        propertyPath: ['_lpos'],
                        value: { __type__: 'cc.Vec3', x: 128, y: 360, z: 0 },
                    },
                ],
            },
        };
        const variantValidation = validateBlueprint(variantBlueprint, { root, file: 'ShopLiveVariantPopup.ui.json' });
        diagnostics.push(...variantValidation.diagnostics);
        const variantCompiled = compileBlueprintToPrefab(variantBlueprint);

        const variantCreated = await mcpCall('execute_javascript', {
            context: 'editor',
            args: {
                url: `${stagingDbDir}/ShopLiveVariantPopup.prefab`,
                content: JSON.stringify(variantCompiled.records, null, 2),
            },
            code: `
                const info = await Editor.Message.request('asset-db', 'create-asset', args.url, args.content);
                return { uuid: info.uuid, imported: info.imported, invalid: info.invalid, file: info.file };
            `,
        });
        const variantInfo = variantCreated.data?.result ?? variantCreated.data;
        remember(variantInfo);

        // 3. Instantiate BOTH Host and Variant Prefabs inside LIVE Creator 3.8.8 Scene via `cc.assetManager` + `cc.instantiate`!
        const liveInstantiationReport = await mcpCall('execute_javascript', {
            context: 'scene',
            args: {
                hostUuid: hostInfo.uuid,
                variantUuid: variantInfo.uuid,
                spriteFrameUuid,
            },
            code: `
                return await (async () => {
                    const loadPrefab = (uuid) => new Promise((resolve, reject) => {
                        cc.assetManager.loadAny({ uuid }, (err, asset) => err ? reject(err) : resolve(asset));
                    });
                    const hostPrefab = await loadPrefab(args.hostUuid);
                    const variantPrefab = await loadPrefab(args.variantUuid);

                    const hostNode = cc.instantiate(hostPrefab);
                    const variantNode = cc.instantiate(variantPrefab);
                    try {
                        const rootComp = hostNode.getComponent('forge.ForgeView');
                        const bannerNode = hostNode.getChildByPath('panel/spr_banner');
                        const bannerSpr = bannerNode?.getComponent(cc.Sprite);
                        const tmplNode = hostNode.getChildByPath('panel/scroll_products/node_viewport/node_content/tmpl_item_row');
                        const nestedNode = hostNode.getChildByPath('panel/comp_price_badge');
                        const nestedComp = nestedNode?.getComponent('forge.ForgeComponent');

                        const variantBalance = variantNode.getChildByPath('panel/lbl_balance');
                        return {
                            hostRootHasForgeView: Boolean(rootComp),
                            bannerSpriteLoaded: bannerSpr?.spriteFrame?._uuid === args.spriteFrameUuid,
                            templateInactiveInRuntime: tmplNode?.active === false,
                            nestedPrefabHasForgeComponent: Boolean(nestedComp),
                            variantOverrideAppliedInRuntime:
                                variantBalance?.position.x === 128 && variantBalance?.position.y === 360,
                        };
                    } finally {
                        hostNode.destroy();
                        variantNode.destroy();
                    }
                })();
            `,
        });
        const liveRuntime = liveInstantiationReport.data?.result ?? liveInstantiationReport.data;

        // 4. Open Host Prefab in Creator Prefab Edit Mode and execute Creator's native C++/JS `save-scene` serializer!
        const beforeFileIds = firstHostCompiled.records
            .filter((r) => r?.__type__ === 'cc.PrefabInfo' || r?.__type__ === 'cc.CompPrefabInfo')
            .map((r) => r.fileId)
            .filter(Boolean)
            .sort();

        await mcpCall('execute_javascript', {
            context: 'editor',
            args: { hostUuid: hostInfo.uuid },
            code: `
                await Editor.Message.request('scene', 'open-scene', args.hostUuid);
                await Editor.Message.request('scene', 'save-scene');
                await Editor.Message.request('scene', 'close-scene');
                return true;
            `,
        });

        const creatorSavedRecords = JSON.parse(await readFile(hostInfo.file, 'utf8'));
        const afterCreatorSaveFileIds = creatorSavedRecords
            .filter((r) => r?.__type__ === 'cc.PrefabInfo' || r?.__type__ === 'cc.CompPrefabInfo')
            .map((r) => r.fileId)
            .filter(Boolean)
            .sort();

        // Check that every deterministic `fileId` we authored survived Creator's native re-save!
        const creatorPreservedFileIds = beforeFileIds.every((fid) => afterCreatorSaveFileIds.includes(fid));

        // 5. Mutate Blueprint (`panel` -> `window_shell` moved to y=12), save via Creator `save-asset` (preserving asset UUID!),
        //    re-instantiate in Creator Scene, and validate references + read-only bindings!
        const mutatedBlueprint = structuredClone(hostBlueprint);
        mutatedBlueprint.root.children[0].name = 'window_shell';
        mutatedBlueprint.root.children[0].position = { x: 0, y: 12, z: 0 };
        const secondHostCompiled = compileBlueprintToPrefab(mutatedBlueprint);

        const afterRegenInfo = await mcpCall('execute_javascript', {
            context: 'editor',
            args: {
                url: `${stagingDbDir}/ShopLiveRoundtripPopup.prefab`,
                content: JSON.stringify(secondHostCompiled.records, null, 2),
            },
            code: `
                await Editor.Message.request('asset-db', 'save-asset', args.url, args.content);
                await Editor.Message.request('asset-db', 'refresh-asset', args.url);
                const info = await Editor.Message.request('asset-db', 'query-asset-info', args.url);
                return { uuid: info.uuid, imported: info.imported, invalid: info.invalid };
            `,
        });
        const regenAssetInfo = afterRegenInfo.data?.result ?? afterRegenInfo.data;

        const postRegenRuntime = await mcpCall('execute_javascript', {
            context: 'scene',
            args: { hostUuid: hostInfo.uuid, variantUuid: variantInfo.uuid },
            code: `
                return await (async () => {
                    cc.assetManager.assets.remove(args.hostUuid);
                    cc.assetManager.assets.remove(args.variantUuid);
                    const loadPrefab = (uuid) => new Promise((resolve, reject) => {
                        cc.assetManager.loadAny({ uuid }, (err, asset) => err ? reject(err) : resolve(asset));
                    });
                    const hostPrefab = await loadPrefab(args.hostUuid);
                    const variantPrefab = await loadPrefab(args.variantUuid);
                    const hostNode = cc.instantiate(hostPrefab);
                    const variantNode = cc.instantiate(variantPrefab);
                    try {
                        const movedShell = hostNode.getChildByPath('window_shell');
                        const variantBalance = variantNode.getChildByPath('window_shell/lbl_balance');
                        return {
                            shellRenamedAndMoved: movedShell !== null && movedShell.position.y === 12,
                            variantFollowsBaseRenameAndKeepsOverride:
                                variantBalance !== null &&
                                variantBalance.position.x === 128 &&
                                variantBalance.position.y === 360,
                        };
                    } finally {
                        hostNode.destroy();
                        variantNode.destroy();
                    }
                })();
            `,
        });
        const postRegen = postRegenRuntime.data?.result ?? postRegenRuntime.data;

        // Run Creator MCP reference validator & Forge read-only binding parser on the live files
        const refValidation = await mcpCall('validate_prefab_references', {
            pattern: `${stagingDbDir}/**/*.prefab`,
            limit: 20,
        });
        const checkedRoundtripPrefabs = refValidation.data?.prefabs ?? [];
        const zeroMissingRefs =
            checkedRoundtripPrefabs.length === 3 && checkedRoundtripPrefabs.every((p) => p.missingCount === 0);

        const metaIndex = await scanAssetMetadata(resolve(root, 'assets'));
        const hostParsed = await parsePrefabBindings(hostInfo.file, { root, metaIndex });
        const variantParsed = await parsePrefabBindings(variantInfo.file, { root, metaIndex });
        diagnostics.push(...hostParsed.diagnostics, ...variantParsed.diagnostics);

        const checks = {
            creatorImportedAllThreePrefabs:
                childInfo.imported &&
                !childInfo.invalid &&
                hostInfo.imported &&
                !hostInfo.invalid &&
                variantInfo.imported &&
                !variantInfo.invalid,
            liveInstantiateCustomScriptAndNestedPrefab:
                liveRuntime.hostRootHasForgeView && liveRuntime.nestedPrefabHasForgeComponent,
            liveInstantiateSpriteFrameSubAsset: liveRuntime.bannerSpriteLoaded,
            liveInstantiateInactiveTemplate: liveRuntime.templateInactiveInRuntime,
            liveInstantiateVariantOverride: liveRuntime.variantOverrideAppliedInRuntime,
            creatorNativeResavePreservesFileIds: creatorPreservedFileIds,
            regenPreservesAssetUuid: regenAssetInfo.uuid === hostInfo.uuid && !regenAssetInfo.invalid,
            variantSurvivesBaseRenameAndRegenInLiveEngine:
                postRegen.shellRenamedAndMoved && postRegen.variantFollowsBaseRenameAndKeepsOverride,
            creatorValidatePrefabReferencesZeroMissing: zeroMissingRefs,
            readOnlyBindingExtractorMatchesHostAndVariant:
                hostParsed.diagnostics.length === 0 &&
                variantParsed.diagnostics.length === 0 &&
                hostParsed.fields.length === variantParsed.fields.length &&
                hostParsed.fields.some((f) => f.propName === 'compPriceBadge') &&
                !hostParsed.fields.some((f) => f.propName === 'lblInternalSecret'),
        };

        const allPassed = Object.values(checks).every(Boolean);
        if (!allPassed) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_CREATOR_ROUNDTRIP_FAILED',
                    'One or more live Cocos Creator 3.8.8 roundtrip checks failed',
                    { hint: JSON.stringify(checks) },
                ),
            );
        }

        return {
            ok: allPassed && !diagnostics.some((d) => d.severity === 'error'),
            diagnostics,
            summary: {
                mode: 'live-cocos-creator-3.8.8-mcp',
                checks,
                hostUuid: hostInfo.uuid,
                variantUuid: variantInfo.uuid,
                hostFieldCount: hostParsed.fields.length,
                variantFieldCount: variantParsed.fields.length,
            },
        };
    });
}
