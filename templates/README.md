# Forge 游戏工程

此目录是独立的 Cocos Creator 3.8.8 项目。用 Node 22.13 以上的 22.x 或 Node 24 及以上安装开发工具。

1. 执行 `npm ci`。如果系统没有 .NET 8，执行 `npm run luban:setup`。
2. 在 Creator 3.8.8 打开项目，等待资源和类型声明导入完成。从 `assets/boot/Bootstrap.scene` 启动。
3. 执行 `npm run generate` 和 `npm run verify`。预览开启时可运行 `npm run test:preview`、`npm run test:devtools` 和 `npm run test:input`。
4. 运行 `npm run --silent forge -- context` 查看本工程的分包、注册视图与回放文件，按 `summary.commands.newPopup` 预览新窗口。写入需要当前工程自己的 Creator MCP 连接。
5. 在浏览器预览按 **F8**，点击“开始录制”，操作游戏后点击“停止录制”和“导出诊断包”。可用 `npm run forge -- inspect --file temp/forge-diagnostic.json` 离线检查保存到该处的文件。详见[调试与回放](docs/devtools.md)。

查看 [项目协作规则](AGENTS.md) 和 [AI 工具](docs/ai-tools.md)。用 `npm run forge -- capabilities` 查看当前版本的公开接口和命令。调整分包或回放后用 `npm run forge -- fix` 预览文档更新。

`assets/boot/Project.ts` 组装应用，`forge.config.json` 指定分包、表和预览入口。打开项目时请保留场景、预制体和脚本 UUID。每个工程有自己的存档前缀。

框架文件清单保存在 `forge.lock.json`。升级前先提交项目改动，关闭目标工程，在新版本的 Forge 源码目录执行 `npm run forge -- upgrade ../MyGame` 查看差异。详见 [工程管理](docs/projects.md)。
