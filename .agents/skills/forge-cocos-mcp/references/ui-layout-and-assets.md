# UI Layout, Sprites, Text & Design-to-Prefab Guide

## 1. Layout, Scrolling & Clipping

- **Property ownership**:
  - `UITransform` owns `contentSize` and `anchorPoint`; keep layout `scale` at `1` instead of stretching UI art.
  - `Widget` owns pinned edges/centers (`ONCE`, `ON_WINDOW_RESIZE`, or `ALWAYS`). Animate a child `Node` (`node_panel`) rather than properties rewritten by `Widget`.
  - Avoid placing competing `Layout` and `Widget` size drivers on the same node.
- **ScrollView & Mask**:
  - Keep `ScrollView` root → masked `view` → `Layout`-driven `content`.
  - Never attach an extra `Sprite` or `Label` renderer onto a `Mask` node whose renderer slot belongs to `Mask`.
  - For dynamic lists, use `@forge/runtime`'s `VirtualListEngine` (`fixed` or `variable` mode) or `PrefabPool` with stable keys.
- **Popups & input blocking**:
  - `UIManager` manages a shared modal backdrop beneath `'popup'` views; keep `forgeMaskHost` on root and `forgePanel` on the centered dialog child.

## 2. SpriteFrames, Nine-Slice & Importer Metadata

- Distinguish `ImageAsset`, `Texture2D`, and `SpriteFrame` sub-asset UUIDs; never invent sub-asset UUIDs or copy a `.meta` file to duplicate an asset.
- Set `Sprite.sizeMode = CUSTOM` **before** assigning `spriteFrame` when fixed dimensions must survive frame assignment.
- For 9-slice (`SLICED`), verify `left + right` and `top + bottom` fit within source rect in source pixels.

## 3. Prefab Naming & Binding Workflow

1. Prefix interactive or bound nodes (`btn_`, `lbl_`, `spr_`, `node_`), save the Prefab in Creator, and add the field mapping to `project-settings/view-bindings.json`.
2. Run `npm run generate` (`forge bind`) to emit `<ViewName>Binding.ts` and `npm run check` to verify zero drift between Prefab serialized components and TypeScript bindings.
