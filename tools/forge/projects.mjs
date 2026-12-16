import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createCliReport, createDiagnostic } from './diagnostics.mjs';
import { formatWithPrettier } from './format.mjs';
import { frameworkHelpers, frameworkTests } from './framework-tests.mjs';
import { frameworkLock, frameworkVersion, upgradeFramework } from './framework-upgrade.mjs';
import { createProjectGuidance } from './project-guidance.mjs';
import { compileViewBindings } from './view-bindings.mjs';

const exists = async (file) =>
    lstat(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
const json = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'));
const save = async (root, file, value) =>
    writeFile(join(root, file), await formatWithPrettier(JSON.stringify(value), join(root, file)));

const common = [
    '.creator/default-meta.json',
    '.agents/skills/forge-authoring',
    '.agents/skills/forge-cocos-mcp',
    '.gitignore',
    '.prettierrc.json',
    '.prettierignore',
    'eslint.config.mjs',
    'tsconfig.test.json',
    'tools/luban/bin',
    'tools/forge',
    'extensions/forge-release',
    'assets/forge',
    'assets/forge.meta',
    'project-settings/release',
    'project-settings/luban/luban.conf',
    'project-settings/luban/Defines/builtin.xml',
    ...['builder', 'engine', 'project', 'program'].map((name) => 'settings/v2/packages/' + name + '.json'),
    'assets/boot.meta',
    'assets/boot/Bootstrap.scene',
    'assets/boot/Bootstrap.scene.meta',
    'assets/boot/GameRoot.ts',
    'assets/boot/GameRoot.ts.meta',
    'assets/boot/BootFeedback.ts.meta',
    'assets/boot/Project.ts.meta',
    'assets/code.meta',
    'assets/res.meta',
    'assets/code/lobby.meta',
    'assets/res/lobby.meta',
    'assets/code/shared.meta',
];
const sample = [
    'assets/boot/Project.ts',
    'assets/boot/BootFeedback.ts',
    'assets/code/battle.meta',
    'assets/code/battle',
    'assets/code/lobby',
    'assets/code/shared',
    'assets/res/battle.meta',
    'assets/res/battle',
    'assets/res/lobby',
    'project-settings/luban/__tables__.xlsx',
    'project-settings/luban/__beans__.xlsx',
    'project-settings/luban/__enums__.xlsx',
    'project-settings/luban/outputs.json',
    'config-tables',
    'tests/helpers',
    'tests/scenarios/shop.json',
    'docs/sample-game.md',
];

function inside(parent, child) {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function destination(root, path) {
    const simpleName = basename(path) === path && path !== '.' && path !== '..';
    const target = resolve(simpleName ? dirname(root) : root, path);
    // Resolve the nearest existing parent, including any junction in the path.
    let parent = dirname(target);
    while (!(await exists(parent))) {
        const next = dirname(parent);
        if (next === parent) throw Error('Destination filesystem does not exist: ' + parent);
        parent = next;
    }
    if (!(await lstat(parent)).isDirectory() || relative(parent, await realpath(parent))) {
        throw Error('Expected a directory without symbolic links: ' + parent);
    }
    const canonical = resolve(await realpath(parent), relative(parent, target));
    const source = await realpath(root);
    if (inside(source, canonical) && !inside(join(source, 'temp'), canonical))
        throw Error('Create a separate project outside the source tree, for example ../MyGame');
    if (await exists(target)) throw Error('Destination already exists: ' + target);
    return target;
}

async function copyTree(source, target, orchard, local = '') {
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) throw Error('Unexpected symbolic link: ' + source);
    if (stat.isDirectory()) {
        for (const entry of await readdir(source)) {
            if (
                entry.startsWith('~$') ||
                entry === 'node_modules' ||
                entry === '.git' ||
                (!orchard && local === 'tools/forge' && entry === 'samples')
            )
                continue;
            await copyTree(join(source, entry), join(target, entry), orchard, local + '/' + entry);
        }
    } else {
        if (!stat.isFile()) throw Error('Expected regular project file: ' + source);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(source, target);
    }
}

// 保留指向框架目录的映射，模板的业务契约由模板本身决定。
function starterAliases(root, mappings, tsconfig) {
    const framework = resolve(root, 'assets/forge');
    const imports = Object.fromEntries(
        Object.entries(mappings.imports).filter(
            ([name, target]) => !name.startsWith('@code/') && inside(framework, resolve(root, target)),
        ),
    );
    for (const contract of ['app-contract', 'cfg/schema']) {
        imports['@code/shared/contracts/' + contract] = './assets/code/shared/contracts/' + contract + '.ts';
    }
    mappings.imports = imports;
    tsconfig.compilerOptions.paths = Object.fromEntries(
        Object.entries(imports).map(([alias, target]) => {
            const wildcard = alias.endsWith('/') ? '*' : '';
            return [alias + wildcard, [target + wildcard]];
        }),
    );
}

async function configure(root, stage, template, game) {
    const orchard = template === 'orchard';
    const project = await json(root, 'forge.config.json');
    const tsconfig = await json(root, 'tsconfig.json');
    const mappings = await json(root, 'import-map.json');
    const pkg = await json(root, 'package.json');
    const lock = await json(root, 'package-lock.json');
    const name =
        game
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'forge-game';
    pkg.name = lock.name = lock.packages[''].name = name;
    pkg.uuid = randomUUID();
    project.savePrefix = 'game-' + pkg.uuid + ':v2:';
    project.template = template;
    if (!orchard) {
        project.layout.defaultDomain = 'lobby';
        project.layout.features = { 'assets/code/lobby': 'code-lobby' };
        project.layout.resourceBundles = { 'assets/res/lobby': 'res-lobby' };
        project.preview = { home: 'lobby.start', openButton: 'btn_open' };
        delete project.luban.dataRoutes;
        delete project.luban.projections;
        delete project.luban.safeProducts;
        starterAliases(root, mappings, tsconfig);
    }
    const file = join(stage, 'assets/boot/Project.ts');
    const source = await readFile(file, 'utf8');
    const prefix = /export const savePrefix\s*=\s*'[^']+';/;
    if (!prefix.test(source)) throw Error('Missing project save prefix');
    await writeFile(file, source.replace(prefix, "export const savePrefix = '" + project.savePrefix + "';"));
    await writeFile(join(stage, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
    for (const [path, value] of Object.entries({
        'package.json': pkg,
        'tsconfig.json': tsconfig,
        'import-map.json': mappings,
        'forge.config.json': project,
    }))
        await save(stage, path, value);
    const binding = await compileViewBindings(stage, project.gameBindings, { write: true });
    if (binding.diagnostics.length) throw Error(JSON.stringify(binding.diagnostics));
    await createProjectGuidance(stage, project);
    const managed = await frameworkLock(stage);
    await save(stage, 'forge.lock.json', managed);
    return { name, uuid: pkg.uuid, views: binding.summary.classes, managedFiles: Object.keys(managed.files).length };
}

async function create(root, path, flags) {
    const template = flags.template ?? 'blank';
    if (!['blank', 'orchard', 'puzzle', 'courier'].includes(template))
        throw Error('Unknown project template ' + template);
    if (!(await exists(join(root, 'templates/base')))) throw Error('Run create from the Forge source distribution');
    const target = await destination(root, path);
    const orchard = template === 'orchard';
    const files = [...common, ...(orchard ? sample : [])];
    if (orchard) {
        for (const name of await readdir(join(root, 'tests'))) {
            if (name.endsWith('.ts') && name !== 'projects.test.ts') files.push('tests/' + name);
        }
    } else {
        files.push('assets/code/shared/contracts.meta', 'assets/code/lobby/LobbyModuleEntry.ts.meta');
        for (const file of [...frameworkTests, ...frameworkHelpers]) files.push('tests/' + file);
    }
    for (const name of await readdir(join(root, 'docs'))) {
        if (name.endsWith('.md') && !['sample-game.md', 'framework-review.md', 'framework-recheck.md'].includes(name))
            files.push('docs/' + name);
    }
    const summary = { template, target, frameworkVersion, dryRun: !!flags['dry-run'] };
    if (summary.dryRun) return createCliReport('create', [], summary);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    const stage = await mkdtemp(join(parent, '.forge-create-'));
    try {
        for (const file of files) await copyTree(join(root, file), join(stage, file), orchard, file);
        if (!orchard) {
            await copyTree(join(root, 'templates/base'), stage, false);
            // 两个独立示例共用已由 Creator 制作的九格预制体与根脚本标识。
            if (template === 'courier') {
                for (const path of [
                    'assets/res/lobby/prefabs/LobbyStartPage.prefab',
                    'assets/res/lobby/prefabs/LobbyStartPage.prefab.meta',
                    'assets/code/lobby/start/LobbyStartPage.ts.meta',
                ]) {
                    await copyTree(join(root, 'templates/puzzle', path), join(stage, path), false);
                }
            }
            await copyTree(join(root, 'templates', template), stage, false);
        }
        await copyFile(join(root, 'templates/README.md'), join(stage, 'README.md'));
        Object.assign(summary, await configure(root, stage, template, basename(target)));
        if (await exists(target)) throw Error('Destination already exists: ' + target);
        await rename(stage, target);
        return createCliReport('create', [], summary);
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

export async function projectCommand(root, command, path, flags) {
    try {
        if (command === 'version') {
            const lock = (await exists(join(root, 'forge.lock.json')))
                ? await json(root, 'forge.lock.json')
                : undefined;
            return createCliReport('version', [], {
                frameworkVersion,
                lockedVersion: lock?.version ?? null,
                managedFiles: Object.keys(lock?.files ?? {}).length,
            });
        }
        if (command === 'upgrade') {
            if (flags.write && flags['dry-run']) throw Error('Choose --write or --dry-run');
            return await upgradeFramework(root, resolve(root, path), !!flags.write, { recover: !!flags.recover });
        }
        return await create(root, path, flags);
    } catch (error) {
        return createCliReport(command, [createDiagnostic('FORGE_PROJECT_' + command.toUpperCase(), error.message)]);
    }
}
