# MCP Session Identity, Import Readiness & Calibrated Preview Input

## 1. Project Identity & Editor Reloads

- Use the local endpoint from this project's `funplay-cocos-mcp.config.json`. When a project identity is configured the client routes through `/mcp/project/<project-id>/`. Verify `project_path` matches the current workspace root before making edits.
- Reloading Cocos Creator invalidates screenshot `captureId`s; re-read editor state and capture fresh screenshots after reload.

## 2. Async Asset Import & Preview Readiness

- After `refresh_assets` or external script/asset writes, use `check_asset_ready` plus `run_script_diagnostics` and `npm run check`.
- Query `get_preview_mode` to distinguish browser preview from Editor Game View; `get_runtime_state`, `pause_runtime`, and `resume_runtime` control the Editor Game View.

## 3. Pixel-Calibrated Click & Frame-Paced Drag

1. Capture the target view (`capture_game_screenshot` / `capture_preview_screenshot`) and note its `captureId`.
2. Call `simulate_mouse_click` or `simulate_mouse_drag` with `captureId` and `coordinateSpace="image-pixels"`, reading coordinates directly from that PNG.
3. Verify resulting gameplay state and fresh screenshots after interaction.
