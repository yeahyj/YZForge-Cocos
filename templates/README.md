# Forge 游戏工程

此目录是独立的 Cocos Creator 3.8.8 项目。用 Node 22.13 以上的 22.x 或 Node 24 及以上安装开发工具。

1. 执行 `npm ci`。如果系统没有 .NET 8，执行 `npm run luban:setup`。
2. 在 Creator 3.8.8 打开项目，等待资源和类型声明导入完成。从 `assets/boot/Bootstrap.scene` 启动。
3. 执行 `npm run generate` 和 `npm run verify`。预览开启时可运行 `npm run test:preview`、`npm run test:devtools` 和 `npm run test:input`。
4. 用 `npm run forge -- explain` 查看实际入口，`npm run forge -- new popup lobby.help --empty` 预览新窗口。写入需要当前项目自己的 Creator MCP 连接。

`assets/boot/Project.ts` 组装应用，`forge.config.json` 指定分包、表和预览入口。打开项目时请保留场景、预制体和脚本 UUID。每个工程有自己的存档前缀。

框架文件清单保存在 `forge.lock.json`。升级前先提交项目改动，关闭目标工程，在新版本的 Forge 源码目录执行 `npm run forge -- upgrade ../MyGame` 查看差异。详见 [工程管理](docs/projects.md)。
