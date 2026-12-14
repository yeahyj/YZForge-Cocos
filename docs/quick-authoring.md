# 减少常见功能的接入步骤

用 `npm run --silent forge -- context` 查看自己项目可用的域和真实入口。下文以默认的 `lobby` 为例。生成命令默认预览文件范围，显式加 `--write` 才会写入。生成后运行 `npm run generate` 和 `npm run verify`。

## 短文本确认框

Cocos 应用创建时已注册 `forge.confirm`。在视图的异步操作中传入当前会话作用域。点击确定才继续执行，返回键、取消按钮和关闭调用方都会得到 false。异步续体使用 `scope.commit` 检查操作归属。

```ts
const ok = await ctx.ui.confirm('要重新开始本局吗？', {
    owner: session.scope,
    title: '重新开始',
    accept: '重新开始',
    cancel: '继续游戏',
});
if (ok) session.scope.commit(() => vm.restart());
```

这里的 `ctx` 是切片的视图上下文，`vm.restart` 由业务定义。可将当前语言的词条直接传给这些参数。默认标题和按钮是中文。可向 `createCocosApp` 传入 `createConfirmation` 统一替换外观。自定义宿主在 `UIManagerOptions` 提供同名视图工厂。工厂失败会抛错，调用方应走自己的异常提示。长文、富文本或多项选择请使用独立弹窗，保持阅读和输入体验。

## 新增一局玩法

```sh
npm run forge -- new gameplay lobby.puzzle
npm run forge -- new gameplay lobby.puzzle --write
npm run forge -- test LobbyPuzzleSession
```

写入时保持本项目的 Creator 打开。生成器创建一个无引擎依赖的 `LobbyPuzzleSession` 和对应的 Node 测试。创建实例时传入 `player.startGame()` 返回的局作用域，或一个由调用方持有的子作用域。生成的类继承 `CommandStore`。读取 `state()`、`canUndo()`、`canRedo()` 即可驱动界面。示例测试覆盖命令、撤销、重做和离场后忽略迟到结果。替换计分规则即可开始实现自己的逻辑。需要完整界面时，使用 `new page` 或 `new popup` 生成包含 Store、ViewModel、绑定、预制体和注册的切片。跨域只在共享契约中声明视图键和参数。

## 一次创建 Luban 表和分包输出

```sh
npm run forge -- new table lobby.rewards --fields "name:string,amount:int,enabled:bool"
npm run forge -- new table lobby.rewards --fields "name:string,amount:int,enabled:bool" --write
npm run forge -- table --name TbLobbyRewards --key 1
```

标准工程中，命令会生成 `config-tables/lobby-rewards.xlsx`，在 `__tables__.xlsx` 注册 `TbLobbyRewards`，并按所属资源包生成 JSON 和零引擎类型。目标目录与默认目录不同时自动补充 `luban.dataRoutes`。返回的 `summary.asset` 包含声明资源键所需的值。

```ts
import { defineAssetKey } from '@forge/contracts';
import { acquireLubanTable } from '@forge/runtime';
import { TbLobbyRewards } from '@code/shared/contracts/cfg/schema';

const rewards = defineAssetKey('lobby/rewards-table', 'res-lobby', 'config/lobby-rewards', 'JsonAsset');
const table = await acquireLubanTable(ctx.assets, rewards, TbLobbyRewards, session.scope);
```

主键固定为 `id:int`，附加字段支持 int、long、float、double、string 和 bool。省略 `--fields` 时添加 `name:string`，加 `--empty` 可跳过样例行。复杂结构、已有类型和引用表沿用标准 Luban 编辑流程。

Luban 的 `long` 在 TypeScript 中映射为 `number`。表格编辑和严格导出都会拒绝超出 `-9007199254740991` 到 `9007199254740991` 范围的整数，并报告 `FORGE_LUBAN_UNSAFE_INTEGER`。需要精确保留更长编号时使用 `string`，并在 Excel 输入前将单元格设为文本。

新表命令在临时目录执行严格导表，再以同一份计划发布。预演时检查 `summary.files` 中的工作簿、注册表和配置改动，以及 `summary.outputs` 中的全部生成文件操作。输出可能包括其他尚未导出的表、同源投影、类型文件、元数据和产物清单。`summary.generated` 汇总变更路径，移动会同时列出原路径和目标路径。

如果 `summary.requiresCreator` 为 `true`，计划中包含资源移动或删除。先在 Creator 打开当前工程，运行 `npm run forge -- doctor --editor`，确认无误后再执行 `--write`。严格导表或编辑器连接检查失败时不会发布源表。若源表已保存后资源导入失败，按诊断修复后重跑 `npm run generate`，无需重复注册。

## 棋盘与范围查询

```ts
import { BoardGrid, gridRoute } from '@forge/kits/grid';
import { SpatialIndex } from '@forge/kits/spatial';

const grid = new BoardGrid(8, 8);
const path = gridRoute(grid.width, grid.height, 0, 63, (cell) => cell !== 27);
const region = grid.connected(0, (cell) => cell < 8);
const points = new SpatialIndex<string>(100);
points.set('a', 15, 20);
const nearest = points.nearest(0, 0, 25);
const visible = points.query(0, 0, 100);
points.delete('a');
```

`BoardGrid` 的 `square`、`diagonal`、`hex` 分别使用四邻、八邻和六邻。六边形棋盘按轴坐标构成平行四边形。已有的 `gridRoute` 只适用于四邻接方格。动态点索引支持负坐标，同一标识再次写入即移动。查询包含边界，等距离按首次登记顺序取最近点。高频查询可传入复用数组。属性计算继续使用已有的 `@forge/kits/attributes`。
