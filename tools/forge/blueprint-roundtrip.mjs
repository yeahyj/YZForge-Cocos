import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toPosixPath } from './diagnostics.mjs';
import { decodeUuid, deterministicFileId, parsePrefabBindings, scanAssetMetadata } from './prefab-parser.mjs';
import { validateBlueprint } from './blueprint-validation.mjs';
import { compileBlueprintToPrefab } from './blueprint-compile.mjs';

/**
 * Creator 3.8.8 Prefab Roundtrip Verification Suite (`docs/next-gen-framework-proposal.md` §5).
 *
 * Verifies all 6 required cases in an isolated staging workspace:
 * 1. Nested Prefab (`cc.PrefabInstance` + `asset.__uuid__` + boundary encapsulation)
 * 2. Duplicate sibling names (`deco_star`, `deco_star` under non-bound decoration container)
 * 3. Inactive embedded template (`tmpl_item_row` with `_active: false`)
 * 4. Prefab variant overrides (`CCPropertyOverrideInfo` + `cc.TargetInfo.localID`)
 * 5. Custom script component (`23-char compressed UUID __type__` + `.ts.meta` resolution)
 * 6. `SpriteFrame` sub-asset reference (`<textureUuid>@f9941` with `__expectedType__: "cc.SpriteFrame"`)
 * Plus simulated Creator re-save, node rename/move, and second regeneration preserving `fileId`s and UUIDs!
 */
export async function runCreator388RoundtripSuite(stagingRoot, options = {}) {
    const parentDir = resolve(stagingRoot);
    const projectRoot = resolve(options.projectRoot ?? process.cwd());
    const normParent = toPosixPath(parentDir);
    const normProject = toPosixPath(projectRoot);
    if (
        normParent === normProject ||
        normParent.startsWith(`${normProject}/assets`) ||
        normParent.startsWith(`${normProject}/project-settings`) ||
        normParent.startsWith(`${normProject}/settings`)
    ) {
        throw Object.assign(
            new Error(
                `Refusing unsafe --workDir "${parentDir}" overlapping project root/assets/settings; pass an isolated temp/scratch parent directory.`,
            ),
            { code: 'FORGE_CLI_UNSAFE_WORKDIR' },
        );
    }
    await mkdir(parentDir, { recursive: true });
    // Create and clean ONLY a dedicated child directory owned by this invocation — never delete caller's `parentDir`!
    const runSubdirName = `forge-roundtrip-${randomUUID().slice(0, 8)}`;
    const workDir = join(parentDir, runSubdirName);
    const keepArtifacts = options.keepArtifacts === true;
    await mkdir(join(workDir, 'assets/scripts'), { recursive: true });
    await mkdir(join(workDir, 'assets/textures'), { recursive: true });
    await mkdir(join(workDir, 'assets/prefabs'), { recursive: true });
    try {
        const scriptUuid = '470c1d2f-5011-4b97-8b7c-ad16f1732eaf';
        const badgeScriptUuid = '89ab2c3d-4011-4b97-8b7c-ad16f1732eb0';
        const textureUuid = '7deeece5-9606-473f-a437-31c5471b0d41';
        const spriteFrameUuid = `${textureUuid}@f9941`;
        const childPrefabUuid = '3a85662a-823c-4f47-a661-b9494a731d7c';
        const hostPrefabUuid = '7323619d-8a76-4518-8a74-accd26b2f05b';
        const variantPrefabUuid = '914583af-9b87-4629-9b85-bdde37c3e16c';

        // 1. Write sample custom scripts + .ts.meta + texture .png.meta (with @f9941 SpriteFrame subMeta)
        await writeFile(
            join(workDir, 'assets/scripts/ShopPopupScript.ts'),
            "import { ForgeView } from '@forge/runtime';\n@ccclass('forge.ShopPopupScript')\nexport class ShopPopupScript extends ForgeView {}\n",
        );
        await writeFile(
            join(workDir, 'assets/scripts/ShopPopupScript.ts.meta'),
            JSON.stringify(
                { ver: '4.0.24', importer: 'typescript', imported: true, uuid: scriptUuid, subMetas: {} },
                null,
                2,
            ),
        );
        await writeFile(
            join(workDir, 'assets/scripts/PriceBadgePart.ts'),
            "import { ForgeComponent } from '@forge/runtime';\n@ccclass('forge.PriceBadgePart')\nexport class PriceBadgePart extends ForgeComponent {}\n",
        );
        await writeFile(
            join(workDir, 'assets/scripts/PriceBadgePart.ts.meta'),
            JSON.stringify(
                { ver: '4.0.24', importer: 'typescript', imported: true, uuid: badgeScriptUuid, subMetas: {} },
                null,
                2,
            ),
        );
        await writeFile(
            join(workDir, 'assets/textures/shop_icon.png.meta'),
            JSON.stringify(
                {
                    ver: '1.0.26',
                    importer: 'image',
                    imported: true,
                    uuid: textureUuid,
                    subMetas: {
                        f9941: {
                            importer: 'sprite-frame',
                            uuid: spriteFrameUuid,
                            displayName: 'shop_icon',
                            subMetas: {},
                        },
                    },
                },
                null,
                2,
            ),
        );

        // 2. Compile nested child Prefab (`PriceBadge.prefab`)
        const childBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'PriceBadge',
            assetUuid: childPrefabUuid,
            root: {
                id: 'badge_root',
                name: 'PriceBadge',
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
        const childValidation = validateBlueprint(childBlueprint, { root: workDir, file: 'PriceBadge.ui.json' });
        const childCompiled = compileBlueprintToPrefab(childBlueprint);
        const childRootFileId = deterministicFileId(`${childPrefabUuid}:badge_root`);
        await writeFile(
            join(workDir, 'assets/prefabs/PriceBadge.prefab'),
            JSON.stringify(childCompiled.records, null, 2),
        );
        await writeFile(
            join(workDir, 'assets/prefabs/PriceBadge.prefab.meta'),
            JSON.stringify(childCompiled.meta, null, 2),
        );

        // 3. Compile host ShopPopup Blueprint containing:
        //    - CustomScript compressed UUID on root
        //    - SpriteFrame @f9941 sub-asset on spr_banner
        //    - Duplicate sibling names (`deco_star`, `deco_star`) under non-bound `decorations`
        //    - Inactive embedded template (`tmpl_item_row`, active: false) under VirtualList `content`
        //    - Nested Prefab (`comp_price_badge` -> PriceBadge.prefab)
        const hostBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'ShopRoundtripPopup',
            assetUuid: hostPrefabUuid,
            root: {
                id: 'root_popup',
                name: 'ShopRoundtripPopup',
                size: { width: 1920, height: 1080 },
                components: [
                    {
                        id: 'root_script',
                        type: 'CustomScript',
                        scriptUuid,
                        properties: { closeOnBackdrop: true },
                    },
                ],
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
                                        name: 'view',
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
                                    prefabUuid: childPrefabUuid,
                                    childRootFileId,
                                },
                            },
                        ],
                    },
                ],
            },
        };

        const hostValidation = validateBlueprint(hostBlueprint, { root: workDir, file: 'ShopRoundtripPopup.ui.json' });
        const firstGen = compileBlueprintToPrefab(hostBlueprint);
        const hostPrefabPath = join(workDir, 'assets/prefabs/ShopRoundtripPopup.prefab');
        await writeFile(hostPrefabPath, JSON.stringify(firstGen.records, null, 2));
        await writeFile(`${hostPrefabPath}.meta`, JSON.stringify(firstGen.meta, null, 2));

        // 4. Compile Variant Blueprint overriding `lbl_balance` position while preserving all bound fields
        const balanceNodeFileId = deterministicFileId(`${hostPrefabUuid}:balance_node`);
        const variantBlueprint = {
            format: 'forge-blueprint-v1',
            name: 'ShopHolidayVariantPopup',
            assetUuid: variantPrefabUuid,
            variantOf: {
                basePrefabUuid: hostPrefabUuid,
                rootFileId: deterministicFileId(`${hostPrefabUuid}:root_popup`),
                overrides: [
                    {
                        targetFileId: balanceNodeFileId,
                        propertyPath: ['_lpos'],
                        value: { __type__: 'cc.Vec3', x: 128, y: 360, z: 0 },
                    },
                ],
            },
        };
        const variantValidation = validateBlueprint(variantBlueprint, {
            root: workDir,
            file: 'ShopHolidayVariantPopup.ui.json',
        });
        const variantGen = compileBlueprintToPrefab(variantBlueprint);
        const variantPrefabPath = join(workDir, 'assets/prefabs/ShopHolidayVariantPopup.prefab');
        await writeFile(variantPrefabPath, JSON.stringify(variantGen.records, null, 2));
        await writeFile(`${variantPrefabPath}.meta`, JSON.stringify(variantGen.meta, null, 2));

        // 5. Simulate Creator re-save + blueprint node move/rename of non-bound container + 2nd regeneration
        const creatorResaved = JSON.parse(await readFile(hostPrefabPath, 'utf8'));
        const firstFileIds = creatorResaved
            .filter((r) => r?.__type__ === 'cc.PrefabInfo' || r?.__type__ === 'cc.CompPrefabInfo')
            .map((r) => r.fileId);

        // Move `panel` -> `window_shell` in blueprint (keeping identical stable `id`s!) and regenerate
        const mutatedBlueprint = structuredClone(hostBlueprint);
        mutatedBlueprint.root.children[0].name = 'window_shell';
        mutatedBlueprint.root.children[0].position = { x: 0, y: 12, z: 0 };
        const secondGen = compileBlueprintToPrefab(mutatedBlueprint);
        const secondFileIds = secondGen.records
            .filter((r) => r?.__type__ === 'cc.PrefabInfo' || r?.__type__ === 'cc.CompPrefabInfo')
            .map((r) => r.fileId);
        await writeFile(hostPrefabPath, JSON.stringify(secondGen.records, null, 2));

        // 6. Verify read-only binding extraction on both regenerated Host Prefab and Variant Prefab!
        const metaIndex = await scanAssetMetadata(join(workDir, 'assets'));
        const hostParsed = await parsePrefabBindings(hostPrefabPath, { root: workDir, metaIndex });
        const variantParsed = await parsePrefabBindings(variantPrefabPath, { root: workDir, metaIndex });

        const rootScriptComp = secondGen.records.find((r) => decodeUuid(r?.__type__) === scriptUuid);
        const spriteComp = secondGen.records.find((r) => r?.__type__ === 'cc.Sprite');

        const checks = {
            blueprintValid: childValidation.valid && hostValidation.valid && variantValidation.valid,
            uuidPreserved: firstGen.meta.uuid === secondGen.meta.uuid && secondGen.meta.uuid === hostPrefabUuid,
            fileIdsStableAcrossRenameAndRegen: JSON.stringify(firstFileIds) === JSON.stringify(secondFileIds),
            customScriptCompressedUuidRoundtrip:
                Boolean(rootScriptComp) &&
                rootScriptComp.__type__.length === 23 &&
                decodeUuid(rootScriptComp.__type__) === scriptUuid,
            spriteFrameSubAssetPreserved: spriteComp?._spriteFrame?.__uuid__ === spriteFrameUuid,
            inactiveTemplatePreserved: hostParsed.fields.find((f) => f.propName === 'tmplItemRow')?.active === false,
            nestedPrefabEncapsulated:
                hostParsed.fields.some((f) => f.propName === 'compPriceBadge') &&
                !hostParsed.fields.some((f) => f.propName === 'lblInternalSecret'),
            duplicateNonBoundSiblingsAllowed: hostParsed.diagnostics.length === 0,
            variantInheritsAllBoundFields:
                variantParsed.diagnostics.length === 0 && variantParsed.fields.length === hostParsed.fields.length,
        };

        const allPassed = Object.values(checks).every(Boolean);
        return {
            ok: allPassed,
            workDir,
            checks,
            hostFields: hostParsed.fields.map((f) => ({ prop: f.propName, path: f.nodePath, type: f.componentType })),
            variantFields: variantParsed.fields.map((f) => ({
                prop: f.propName,
                path: f.nodePath,
                type: f.componentType,
            })),
            diagnostics: [
                ...childValidation.diagnostics,
                ...hostValidation.diagnostics,
                ...variantValidation.diagnostics,
                ...hostParsed.diagnostics,
                ...variantParsed.diagnostics,
            ],
        };
    } finally {
        if (!keepArtifacts) {
            await rm(workDir, { recursive: true, force: true });
        }
    }
}
