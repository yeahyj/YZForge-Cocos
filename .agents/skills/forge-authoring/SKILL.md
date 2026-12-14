---
name: forge-authoring
description: "Author Forge Next vertical slices, Signal Stores, ViewModels, prefab-prefix bindings, asset registries, and Luban config tables in Cocos Creator 3.8.8. Use whenever adding scripts/views/configs, updating import-map/tsconfig aliases, or fixing forge check diagnostics."
---

# Forge Next Authoring, Luban Config & Prefab Binding

## 1. Vertical Slice & Bundle Rules

- Read `npm run --silent forge -- context` in the current project first. Choose a domain from `summary.features`. Place slices under `assets/code/<domain>/<slice>/`. Use the paired resource directory from `forge.config.json`. Never enable bundles on nested subdirectories (`FORGE_MICRO_BUNDLE_FORBIDDEN`).
- Keep code bundles isolated, including type imports (`FORGE_CROSS_BUNDLE_IMPORT`). Share only `ViewKey`, `AssetKey`, pure data contracts, and Luban's generated `@code/shared/contracts/cfg/schema` (`assets/code/shared/contracts/cfg/schema.ts`).
- **Strict 3-Layer Slice (`Store → ViewModel → *Binding View`)**:
  - Do **not** wrap `Store` classes in stateless pass-through `*Service` classes.
  - Do **not** split cohesive classes (< 500 lines) into `import * as` procedural state-bag files.
  - Keep `*ViewModel.ts` 100% free of `'cc'` and `@forge/runtime` imports (`FORGE_VIEWMODEL_UI_DEPENDENCY`).
- **One `@ccclass` per File** (`FORGE_MULTIPLE_CCCLASS_IN_FILE`) and **Strict Alias Parity** between `tsconfig.json` and `import-map.json` (`FORGE_ALIAS_MISMATCH`).

For the shortest path through a change, see [development.md](../../../docs/development.md). Use `capabilities` to find available commands and APIs. Choose a registered view from `context`, then inspect `plan <viewId>`, `impact <file-or-view>` and `test <target> --dry-run`.

Use the current project's `summary.commands.newPopup` to preview a new slice. For a page, table or gameplay slice use `new page <domain>.<name>`, `new table <domain>.<name>` or `new gameplay <domain>.<name>`. Replace both placeholders first. Use `new store PlayerStore` for a Store in the default domain. Review the plan and its prerequisites before using `--write`. Prefer the built-in scoped [bindings](../../../docs/view-bindings.md), [gameplay kits](../../../docs/optional-kits.md) and [storage API](../../../docs/save-v2.md).

Preview deterministic text repairs with `npm run forge -- fix` and review any skipped edits. Run `npm run generate` followed by `npm run verify`. With Creator browser preview enabled, `npm run devtools` records clicks. Choose an existing recording from `summary.scenarios` in `context` and run `npm run forge -- replay <path>`.

For Luban changes, pass the workbook path to `plan`, `impact` or `test`. Check `directViews`, `relatedViews` and `typeOnlyViews` before changing business code. The workbook test includes all known projections.

For a browser report exported with F8, run `npm run forge -- inspect --file <path>` offline. Check `recordedSteps` before replaying it in an isolated preview. Use a view ID and control name for repeated buttons. For recycled rows, register a stable non-player item key with `bindPreviewItem` on each binding. Review `summary.commands.fuzz` before running seeded scenarios. See [DevTools](../../../docs/devtools.md).

## 2. Forge & Luban CLI Commands (`npm run forge -- <cmd>`)

| Task                                                                                         | Command                                                                                                   |
| :------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| Discover CLI commands and supported flags as JSON                                            | `npm run --silent forge -- --help`                                                                        |
| List live view registrations with owner, bindings, resources and tests                       | `npm run --silent forge -- explain`                                                                       |
| List registered Luban tables, files and primary keys                                         | `npm run --silent forge -- table`                                                                         |
| Compare checked Node workloads and storage I/O                                               | `npm run bench`                                                                                           |
| One-time setup of Luban 5.1.0 + portable .NET 8 (if missing)                                 | `npm run luban:setup` (`npm run forge -- luban-setup`)                                                    |
| Compile game tables (`config-tables/` → `schema.ts` + bundle JSONs) + generate `*Binding.ts` | `npm run generate`                                                                                        |
| Compile Luban tables only                                                                    | `npm run forge -- config` (alias: `npm run forge -- luban`)                                               |
| Run full static architecture, Luban `--strict` check, role & binding audit                   | `npm run check`                                                                                           |
| Generate all `*Binding.ts` from authored Prefab roots                                        | `npm run forge -- bind`                                                                                   |
| Generate bundle `AssetKey` manifest                                                          | `npm run forge -- asset-keys --bundleDir <dir> --bundle <bundleName> --const <ConstName> --out <path.ts>` |
| Audit a completed mini game directory or native package                                      | `npm run forge -- release-check --buildDir <artifact> --channel wechat\|douyin\|android-apk\|ios-app`     |
| Inspect a registered map row or preview a field edit                                         | `npm run forge -- table --name <table> --key <key> [--set <field> --value <value>]`                       |

## 3. Adding or Updating Game Tables (`config-tables/`)

1. **Author Excel / XML Schema**:
   - Edit game workbooks in `config-tables/` (row 1 `##var`, row 2 `##type`, row 3 `##group`, row 4 `##` comments). Give the worksheet a descriptive name for designers. Register a new workbook in `project-settings/luban/__tables__.xlsx` using its path relative to `config-tables/`. Use its registered `full_name` in code and CLI commands. The Luban configuration and type definitions live in `project-settings/luban/`.
   - Route bundle-specific JSON outputs via `luban.dataRoutes` in `forge.config.json` so cold boot never downloads non-boot bundle configs.
2. **Generate & Load**:
   - Run `npm run generate` to emit `assets/code/shared/contracts/cfg/schema.ts` and `assets/res/**/config/*.json`.
   - Declare each slice in its view file with `definePage` or `definePopup`. List its tables as `[AssetKey, TbXxx]` pairs. Each open calls `prepare(context, params, tables, scope)` and passes the result to synchronous `onBind(session, data)`. The component’s mount data determines the required return type of `prepare`. Call `registerViews` directly as a statement in the owning feature entry class’s `install` method. For other lifetimes, use `acquireLubanTable` with the owning scope or `acquireLubanTables` for cross-table references.
   - For a keyed edit to an existing workbook, add `--write` to the preview command to apply it after Luban validation, then run `npm run generate`.
   - In ViewModels / pure Node tests, consume `TbXxx` directly (`requireLubanRow(tb, id)` / `tb.get(id)` / `tb.getDataList()`) and construct test fixtures via `parseLubanTable(TbXxx, rawJson)`.

## 4. View Roles & Typed Prefab Bindings

1. Declare the decorated view and its co-located page or popup. With Creator open, run `npm run forge -- ui-scaffold <viewId>` to create the root Prefab. For an existing Prefab, attach the component at its root. Set `forgePanel` to an owned child when using the default popup transition. The root supplies the mask host automatically.
2. Give business-facing nodes typed names such as `btn_buy_pack`, `lbl_buy_pack`, or `node_badge`. For `comp_`, attach exactly one exported project component to the node. Use ordinary names for decorative nodes. Binding field names must be unique within the owning view.
3. Save the Prefab, run `npm run forge -- bind`, and extend the generated sibling `*Binding` class. The generator follows nested Prefabs, checks actual component types and validates role references per instance. A nested view owns its own children.
4. Use `npm run forge -- explain <viewId>` to locate the slice, owner, Prefab, table and tests. Run `npm run check` to verify generated getters, their base-class connection and the effective layout of scene instances and variants. Access authored children through those getters.
