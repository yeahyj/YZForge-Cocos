import { createDiagnostic } from './diagnostics.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:@[0-9a-zA-Z_-]+)?$/i;

/**
 * Offline static validator for `.ui.json` blueprints.
 */
export function validateBlueprint(blueprint, options = {}) {
    const { root = process.cwd(), file = '<blueprint.ui.json>' } = options;
    const diagnostics = [];

    if (!blueprint || typeof blueprint !== 'object' || blueprint.format !== 'forge-blueprint-v1') {
        diagnostics.push(
            createDiagnostic('FORGE_BLUEPRINT_FORMAT', 'Blueprint must declare format: "forge-blueprint-v1"', {
                root,
                file,
                hint: 'Set "format": "forge-blueprint-v1" at the root of the .ui.json file.',
            }),
        );
        return { valid: false, diagnostics };
    }

    if (!blueprint.assetUuid || !UUID_RE.test(blueprint.assetUuid) || blueprint.assetUuid.includes('@')) {
        diagnostics.push(
            createDiagnostic('FORGE_BLUEPRINT_UUID', 'Blueprint root requires a valid 36-char assetUuid', {
                root,
                file,
            }),
        );
    }

    const seenIds = new Set();
    const checkId = (id, nodePath, label) => {
        if (typeof id !== 'string' || id.trim().length === 0) {
            diagnostics.push(
                createDiagnostic('FORGE_BLUEPRINT_ID_MISSING', `Missing stable id on ${label} at "${nodePath}"`, {
                    root,
                    file,
                    assetPath: nodePath,
                    hint: 'Assign a once-allocated stable string id to every blueprint node and component.',
                }),
            );
            return;
        }
        if (seenIds.has(id)) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BLUEPRINT_ID_DUPLICATE',
                    `Duplicate stable id "${id}" on ${label} at "${nodePath}"`,
                    {
                        root,
                        file,
                        assetPath: nodePath,
                        hint: 'Each node and component in a blueprint must have a unique stable id.',
                    },
                ),
            );
            return;
        }
        seenIds.add(id);
    };

    const visit = (node, currentPath, parentVirtualContent = false) => {
        if (!node || typeof node !== 'object') return;
        const path = currentPath ? `${currentPath}/${node.name ?? 'unnamed'}` : (node.name ?? 'root');
        checkId(node.id, path, 'node');

        const components = Array.isArray(node.components) ? node.components : [];
        let hasWidget = false;
        let hasLayout = false;
        const isVirtualContent = Boolean(node.isVirtualContent);

        for (const comp of components) {
            checkId(comp.id, path, `component(${comp.type ?? 'unknown'})`);
            if (comp.type === 'cc.Widget') hasWidget = true;
            if (comp.type === 'cc.Layout') hasLayout = true;
            if (comp.type === 'cc.Sprite' && comp.spriteFrameUuid) {
                if (!UUID_RE.test(comp.spriteFrameUuid)) {
                    diagnostics.push(
                        createDiagnostic(
                            'FORGE_BLUEPRINT_ASSET_REF',
                            `Invalid SpriteFrame UUID "${comp.spriteFrameUuid}" at "${path}"`,
                            {
                                root,
                                file,
                                assetPath: path,
                                hint: 'Use a valid Creator SpriteFrame sub-asset UUID such as "<uuid>@f9941".',
                            },
                        ),
                    );
                }
            }
            if (comp.type === 'CustomScript' && (!comp.scriptUuid || !UUID_RE.test(comp.scriptUuid))) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BLUEPRINT_SCRIPT_REF',
                        `CustomScript component at "${path}" requires a valid 36-char scriptUuid`,
                        { root, file, assetPath: path },
                    ),
                );
            }
        }

        if (hasWidget && node.animateTransform === true) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BLUEPRINT_LAYOUT_CONFLICT',
                    `Node "${path}" combines cc.Widget with animated transform tween`,
                    {
                        root,
                        file,
                        assetPath: path,
                        hint: 'Animate an inner visual child container instead of a Widget-aligned root node.',
                    },
                ),
            );
        }

        if (isVirtualContent && hasLayout) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BLUEPRINT_LAYOUT_CONFLICT',
                    `VirtualList Content node "${path}" must not attach cc.Layout`,
                    {
                        root,
                        file,
                        assetPath: path,
                        hint: 'VirtualList manages Content size and slot coordinates directly; remove cc.Layout.',
                    },
                ),
            );
        }

        if (parentVirtualContent && node.isTemplate === true && node.active !== false) {
            diagnostics.push(
                createDiagnostic(
                    'FORGE_BLUEPRINT_TEMPLATE_ACTIVE',
                    `Embedded VirtualList template "${path}" must set "active": false`,
                    {
                        root,
                        file,
                        assetPath: path,
                        hint: 'Mark embedded template child nodes inactive so they stay hidden prototypes at runtime.',
                    },
                ),
            );
        }

        if (node.nestedPrefab) {
            if (!node.nestedPrefab.prefabUuid || !UUID_RE.test(node.nestedPrefab.prefabUuid)) {
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BLUEPRINT_PREFAB_REF',
                        `Nested Prefab node "${path}" has invalid prefabUuid`,
                        { root, file, assetPath: path },
                    ),
                );
            }
        }

        for (const child of node.children ?? []) {
            visit(child, path, isVirtualContent);
        }
    };

    if (blueprint.variantOf) {
        if (!blueprint.variantOf.basePrefabUuid || !UUID_RE.test(blueprint.variantOf.basePrefabUuid)) {
            diagnostics.push(
                createDiagnostic('FORGE_BLUEPRINT_VARIANT_REF', 'Invalid variantOf.basePrefabUuid', { root, file }),
            );
        }
    } else if (!blueprint.root) {
        diagnostics.push(
            createDiagnostic('FORGE_BLUEPRINT_ROOT_MISSING', 'Blueprint requires a root node definition', {
                root,
                file,
            }),
        );
    } else {
        visit(blueprint.root, '', false);
    }

    return {
        valid: !diagnostics.some((d) => d.severity === 'error'),
        diagnostics,
    };
}
