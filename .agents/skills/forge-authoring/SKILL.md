---
name: forge-authoring
description: "Author Forge Next vertical slices, Signal Stores, ViewModels, ForgeBoundView pages/popups, prefab bindings, UI blueprints, asset registries, and Luban config tables in Cocos Creator 3.8.8. Use whenever adding scripts/views/configs, updating import-map/tsconfig aliases, or fixing forge check diagnostics."
---

# Forge Next Authoring, Luban Config & Prefab Binding

## 1. Vertical Slice & Bundle Rules

- **Coarse Code Bundles Only**: Feature slices live inside coarse code bundles (`assets/code/lobby/<slice>/` in `code-lobby`, `assets/code/battle/<slice>/` in `code-battle`). Never set `isBundle: true` on nested subdirectories (`FORGE_MICRO_BUNDLE_FORBIDDEN`).
- **Cross-Bundle Isolation**: `code-lobby` and `code-battle` must **never** import each other directly (`FORGE_CROSS_BUNDLE_IMPORT`). Share only `ViewKey`, `AssetKey`, pure data contracts, and Luban's generated `@code/shared/contracts/cfg/schema` (`assets/code/shared/contracts/cfg/schema.ts`).
- **Strict 3-Layer Slice (`Store → ViewModel → *Binding View`)**:
  - Do **not** wrap `Store` classes in stateless pass-through `*Service` classes.
  - Do **not** split cohesive classes (< 500 lines) into `import * as` procedural state-bag files.
  - Keep `*ViewModel.ts` 100% free of `'cc'` and `@forge/runtime` imports (`FORGE_VIEWMODEL_UI_DEPENDENCY`).
- **One `@ccclass` per File** (`FORGE_MULTIPLE_CCCLASS_IN_FILE`) and **Strict Alias Parity** between `tsconfig.json` and `import-map.json` (`FORGE_ALIAS_MISMATCH`).

## 2. Forge & Luban CLI Commands (`npm run forge -- <cmd>`)

| Task                                                                                         | Command                                                                                                   |
| :------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| One-time setup of Luban 5.1.0 + portable .NET 8 (if missing)                                 | `npm run luban:setup` (`npm run forge -- luban-setup`)                                                    |
| Compile game tables (`config-tables/` → `schema.ts` + bundle JSONs) + generate `*Binding.ts` | `npm run generate`                                                                                        |
| Compile Luban tables only                                                                    | `npm run forge -- config` (alias: `npm run forge -- luban`)                                               |
| Run full static architecture, Luban `--strict` check, role & binding audit                   | `npm run check`                                                                                           |
| Generate all `*Binding.ts` registered in `project-settings/view-bindings.json`               | `npm run forge -- bind`                                                                                   |
| Generate bundle `AssetKey` manifest                                                          | `npm run forge -- asset-keys --bundleDir <dir> --bundle <bundleName> --const <ConstName> --out <path.ts>` |
| Audit a completed mini game directory or native package                                      | `npm run forge -- release-check --buildDir <artifact> --channel wechat\|douyin\|android-apk\|ios-app`     |
| Inspect a registered map row or preview a field edit                                         | `npm run forge -- table --name <table> --key <key> [--set <field> --value <value>]`                       |

## 3. Adding or Updating Game Tables (`config-tables/`)

1. **Author Excel / XML Schema**:
   - Edit game workbooks in `config-tables/` (row 1 `##var`, row 2 `##type`, row 3 `##group`, row 4 `##` comments). Give the worksheet a descriptive name for designers. Register a new workbook in `project-settings/luban/__tables__.xlsx` using its path relative to `config-tables/`. Use its registered `full_name` in code and CLI commands. The Luban configuration and type definitions live in `project-settings/luban/`.
   - Route bundle-specific JSON outputs (such as battle-only tables) via `luban.dataRoutes` in `forge.config.json` so cold boot never downloads non-boot bundle configs.
2. **Generate & Load**:
   - Run `npm run generate` to emit `assets/code/shared/contracts/cfg/schema.ts` and `assets/res/**/config/*.json`.
   - Declare a view's own tables in its `preloadAssets` and use `parseLubanTable(TbXxx, assets.getSync(key), key.id)` in `createView`. For other lifetimes, use `acquireLubanTable` with the owning scope or `acquireLubanTables` for cross-table references.
   - For a keyed edit to an existing workbook, add `--write` to the preview command to apply it after Luban validation, then run `npm run generate`.
   - In ViewModels / pure Node tests, consume `TbXxx` directly (`requireLubanRow(tb, id)` / `tb.get(id)` / `tb.getDataList()`) and construct test fixtures via `parseLubanTable(TbXxx, rawJson)`.

## 4. View Roles & Typed Prefab Bindings

1. **Declare View Roles (`project-settings/view-roles.json`)**:
   - Keep full-screen root (`forgeMaskHost: ""`) separate from inner animated content (`forgeContent` / `forgePanel`).
2. **Declare Field Bindings (`project-settings/view-bindings.json`)**:
   - Register `{ class, base, target, imports, fields }` and run `npm run generate` to emit `<ViewName>Binding.ts`.
   - Never call `getChildByName`, `getChildByPath`, or `find` in business scripts (`FORGE_BINDING_UNTYPED`).
