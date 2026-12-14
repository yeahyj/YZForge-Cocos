---
name: forge-cocos-mcp
description: "Inspect and edit Cocos Creator 3.8.8 scenes, prefabs, AssetDB assets, UI layouts, sprites, labels, previews, and calibrated screenshots through local Funplay Cocos MCP within Forge Next boundaries. Use when moving/deleting assets, inspecting Creator state, or editing live nodes."
---

# Cocos Creator 3.8.8 & Funplay MCP Workflow (Forge Next)

## 1. Always Verify the Active Editor Project First

- From the current project root, run `npm run forge -- doctor --editor` to verify the active Creator project. Configure the local Funplay extension for this workspace if its connection file is missing. Never copy another project's connection file.
- Use the workspace CLI `npm run mcp -- <tool> '<json>'` (`node tools/forge/mcp.mjs`). It checks the editor-reported `projectPath` against the current project root before calling the requested tool.
- Never hand-edit `.scene`, `.prefab`, or existing `.meta` files as raw text.
- Move or delete assets in `assets/` via Creator AssetDB (`Editor.Message.request('asset-db', 'move-asset' | 'delete-asset', ...)` in `execute_javascript` with `context="editor"`), then refresh `db://assets`.

## 2. Operating Loop

1. **Inspect before mutating**:
   - Check `npm run mcp -- get_editor_state '{}'` or `get_project_info`.
   - Resolve real UUIDs and `db://assets/...` URLs before mutating scene/prefab nodes.
2. **Edit in the right context**:
   - Edit TypeScript and project configs with workspace file tools. Author prefixed binding nodes and the three view role references in Creator. Run `npm run generate` when schemas/configs change, refresh `db://assets` via MCP, and run `npm run check` and `npm run typecheck`.
   - Use `execute_javascript` with `context="scene"` for live scene/prefab hierarchy updates, and `context="editor"` for `Editor.Message.request('asset-db', ...)`.
   - Construct fresh `new cc.Node()` instances when adding children inside a Prefab—never `cc.instantiate()` an edited sibling inside the same Prefab.
3. **Single-owner UI layout & safe-area baseline**:
   - Read `general.designResolution` in this project's `settings/v2/packages/project.json` for width, height, fitWidth and fitHeight.
   - Assign **one owner** per transform property. Keep the root full-screen (`forgeMaskHost`) and animate an inner `Panel` or `Content` node (`forgePanel` / `forgeContent`).
   - Use `@forge/runtime` safe-area utilities (`excludeMenuCapsule`, `computeSymmetricSafeRect`, `computeCenteredPanelRect`, `fitHudTopRow`) for WeChat/Douyin capsule & notch adaptation.
4. **Validate**:
   - Check `get_recent_logs` and run `npm run verify` before finishing.

## 3. Conditional References

- For `Widget` / `Layout` / `ScrollView` / `Mask`, 9-slice `SpriteFrame` trim rules, and label overflow: read [ui-layout-and-assets.md](references/ui-layout-and-assets.md).
- For AssetDB readiness and calibrated preview input: read [preview-input-and-readiness.md](references/preview-input-and-readiness.md).
