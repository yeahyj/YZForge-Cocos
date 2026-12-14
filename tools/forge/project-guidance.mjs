import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { projectFacts } from './project-context.mjs';
import { formatWithPrettier } from './format.mjs';

const agents = 'AGENTS.md';
const author = '.agents/skills/forge-authoring/SKILL.md';
export const guidanceFiles = [agents, author];

const digest = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
const marker = '<!-- forge:project ';
const end = '<!-- /forge:project -->';
const inline = (value) => '`' + String(value).replace(/[`\r\n]/g, ' ') + '`';

function projectBlock(facts) {
    const lines = [
        '## 当前项目',
        '',
        ...facts.features.map(
            ({ path, bundle }) => '- 代码目录 ' + inline(path) + ' 使用分包 ' + inline(bundle) + '。',
        ),
        ...Object.entries(facts.resourceBundles).map(
            ([path, bundle]) => '- 资源目录 ' + inline(path) + ' 使用分包 ' + inline(bundle) + '。',
        ),
        ...(facts.defaultDomain ? ['- 默认业务域为 ' + inline(facts.defaultDomain) + '。'] : []),
        ...(facts.entrypoints.length ? ['- 启动文件包括 ' + facts.entrypoints.map(inline).join('、') + '。'] : []),
        ...(facts.commands.plan ? ['- 通过 ' + inline(facts.commands.plan) + ' 查看首屏的实现和验证范围。'] : []),
        ...(facts.commands.newPopup
            ? ['- 通过 ' + inline(facts.commands.newPopup) + ' 预览新弹窗的文件与注册位置。']
            : []),
        ...(facts.commands.replay
            ? ['- 开启 Creator 浏览器预览后，运行 ' + inline(facts.commands.replay) + ' 回放现有场景。']
            : []),
        ...(facts.commands.fuzz
            ? ['- 用 ' + inline(facts.commands.fuzz) + ' 检查随机动作组合，去掉 `--dry-run` 后在独立预览中执行。']
            : []),
        '- 修改分包或回放文件后，用 ' + inline('npm run forge -- fix') + ' 预览本节的更新。团队补充说明请写在标记外。',
    ];
    const body = lines.join('\n');
    return marker + digest(body) + ' -->\n\n' + body + '\n\n' + end;
}

const rules = `## 分包和业务边界

- 保留 assets/forge、assets/boot、assets/code、assets/res 四个资源根目录。@forge/core 和通用套件保持零引擎依赖。游戏逻辑只放业务目录。
- 在 forge.config.json 的 layout.features 和 layout.resourceBundles 中声明粗粒度分包。业务子目录禁止单独分包。启动代码按需加载安装入口，禁止静态导入业务实现。不同业务分包之间禁止直接值导入或类型导入。共享键、轻量契约和 Luban schema 放在 assets/code/shared/contracts/。
- tsconfig.json 与 import-map.json 的别名严格镜像。值导入的映射指向带 .ts 后缀的脚本。每个 TypeScript 文件至多 500 行和一个 @ccclass。按独立职责拆分，避免 import * as 和无状态的服务透传层。

## 从状态到界面

- 使用 Signal Store → ViewModel → 生成绑定的 View。ViewModel 不依赖 cc 或 @forge/runtime。effect、事件、定时器和资源租约交给明确的 Scope 管理。交互结束时释放业务监听，退场所需的资源归属 visualScope。
- 视图挂在 Prefab 根节点，按钮等业务节点使用 btn_play、lbl_title 等前缀。用 forge bind 生成相邻的绑定类并继承它。不要手写 getChildByName、getChildByPath、find 或 resolveBoundNode。默认弹窗动画的 forgePanel 指向内部面板，根节点承载遮罩。
- 在组件旁声明 definePage 或 definePopup。在所属分包入口的 install 方法内直接调用 registerViews。优先复用运行时内置的视图、虚拟列表、节点池和红点能力。
- 只在磁盘、网络和导表等外部输入边界校验。经济结算使用 TransactionalPersistStore.openLedger 和 commitReceipt，普通偏好使用 PersistStore。

## 作者文件与验证

- 只使用 Luban 配表管线。在 config-tables/ 维护工作簿，在 project-settings/luban/__tables__.xlsx 注册，input 相对 config-tables/，用 full_name 查询。单表按需使用 acquireLubanTable，多表引用使用 acquireLubanTables。
- 不手改生成的绑定、schema 和表 JSON。严禁手改 .scene、.prefab 或现有 .meta，禁止删除重导换 UUID。编辑器操作前运行 npm run forge -- doctor --editor 核对当前工程，再通过本项目的 Creator MCP 和 AssetDB 操作。
- 先运行 npm run --silent forge -- context 和 npm run --silent forge -- capabilities。代码、绑定或配表有变更后依次执行 npm run generate 和 npm run verify。
- 创建切片、导表和生成绑定请查阅 [forge-authoring](.agents/skills/forge-authoring/SKILL.md)。编辑场景和资源请查阅 [forge-cocos-mcp](.agents/skills/forge-cocos-mcp/SKILL.md)。`;

const guide = (block) => '# Forge 游戏工程协作规则\n\n' + block + '\n\n' + rules + '\n';

function updateBlock(source, block) {
    const match = /<!-- forge:project ([0-9a-f]{64}) -->\r?\n\r?\n([\s\S]*?)\r?\n\r?\n<!-- \/forge:project -->/.exec(
        source,
    );
    if (!match || source.split(marker).length !== 2 || source.split(end).length !== 2 || digest(match[2]) !== match[1])
        return { skip: 'Managed project guidance was edited or has ambiguous markers.' };
    return { text: source.replace(match[0], () => (source.includes('\r\n') ? block.replaceAll('\n', '\r\n') : block)) };
}

export async function createProjectGuidance(root, project) {
    const block = projectBlock(await projectFacts(root, project));
    const path = resolve(root, agents);
    await writeFile(path, await formatWithPrettier(guide(block), path), { flag: 'wx' });
    const skill = resolve(root, author);
    const source = await readFile(skill, 'utf8');
    const result = source.includes(marker)
        ? updateBlock(source, block)
        : { text: source.trimEnd() + '\n\n' + block + '\n' };
    if (result.skip) throw Error(result.skip);
    await writeFile(skill, await formatWithPrettier(result.text, skill));
}

/** Only update intact marked sections. Unmarked files belong to the project. */
export function refreshGuidance(source, facts) {
    return source.includes(marker) ? updateBlock(source, projectBlock(facts)) : {};
}
