import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';
import { auditGameBindings } from './game-bindings.mjs';
import { readProjectAliases } from './module-resolution.mjs';
import { featureDomains, layoutIssue, walkFiles } from './project-files.mjs';
import { validateScenario } from './preview-replay.mjs';

const exists = (root, file) =>
    stat(resolve(root, file)).then(
        (info) => info.isFile(),
        () => false,
    );
const safeExample = (subject) => typeof subject === 'string' && /^[a-zA-Z0-9][\w./-]*$/.test(subject);
function within(directory, file) {
    const path = relative(directory, file);
    return path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

/** The manifest also includes newly exported tables without a view declaration yet. */
export async function tableOutputs(root, config) {
    if (!config?.outputManifest) return [];
    const path = resolve(root, config.outputManifest);
    if (!within(root, path) || !(await exists(root, path))) return [];
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    return Object.entries(manifest)
        .filter(
            ([key, item]) =>
                key.startsWith('json/') && item?.path?.endsWith('.json') && within(root, resolve(root, item.path)),
        )
        .map(([, item]) => toPosixPath(relative(root, resolve(root, item.path))));
}

async function readTables(root, config) {
    const { tableCommand } = await import('./table.mjs');
    const { ok, summary } = await tableCommand(root, config, {});
    if (ok) return summary;
}

// Resolve workbooks, generated projections and table symbols through the same relation for all three commands.
export async function selectTarget(root, config, index, target, command) {
    if (!config?.conf)
        return index.select(target, command, /\.json$/i.test(target) ? await tableOutputs(root, config) : []);
    const bookQuery = /\.xlsx$/i.test(target);
    let summary = bookQuery ? await readTables(root, config) : undefined;
    const books = [];
    if (summary) {
        const dir = resolve(root, summary.dataDir);
        for (const entry of summary.tables) {
            if (typeof entry.input !== 'string' || !/^[^,;#@]+\.xlsx$/i.test(entry.input) || isAbsolute(entry.input))
                continue;
            const path = resolve(dir, entry.input);
            if (within(root, dir) && within(dir, path) && (await exists(root, path)))
                books.push(toPosixPath(relative(root, path)));
        }
    }
    const outputs = bookQuery || /\.json$/i.test(target) ? await tableOutputs(root, config) : undefined;
    const plan = index.select(target, command, outputs ? [...outputs, ...books] : []);
    if (
        !plan.file ||
        !(
            bookQuery ||
            plan.file.endsWith('.json') ||
            (config.codeOut && resolve(root, plan.file) === resolve(root, config.codeOut, 'schema.ts'))
        )
    )
        return plan;
    summary ??= await readTables(root, config);
    if (summary) await locateWorkbook(root, config, plan, index, outputs, command, summary);
    return plan;
}

async function locateWorkbook(root, config, plan, index, outputs, command, summary) {
    const output = plan.file.endsWith('.json') ? basename(plan.file, '.json') : undefined;
    const projection = output && config.projections?.[output];
    const symbol = plan.definition?.name ?? plan.symbol;
    const book = /\.xlsx$/i.test(plan.file);
    const matches = summary.tables.filter((entry) =>
        book
            ? typeof entry.input === 'string' &&
              !relative(resolve(root, plan.file), resolve(root, summary.dataDir, entry.input))
            : output
              ? entry.output === (projection?.source ?? output)
              : symbol && entry.full_name === symbol,
    );
    if (!matches.length || (!book && matches.length !== 1)) return;
    const { input } = matches[0];
    if (typeof input !== 'string' || !/^[^,;#@]+\.xlsx$/i.test(input) || isAbsolute(input)) return;
    const directory = resolve(root, summary.dataDir);
    const path = resolve(directory, input);
    if (!within(root, directory) || !within(directory, path) || !(await exists(root, path))) return;
    const tables = summary.tables.filter(
        (entry) => typeof entry.input === 'string' && !relative(path, resolve(directory, entry.input)),
    );
    const sources = new Set(tables.map((entry) => entry.output).filter(Boolean));
    const projections = Object.entries(config.projections ?? {}).filter(([, rule]) => sources.has(rule.source));
    const names = new Set([...sources, ...projections.map(([name]) => name)]);
    // The graph covers explicitly declared tables. The manifest includes tables without a view yet.
    const known = new Set([...(outputs ?? (await tableOutputs(root, config))), ...index.modules.keys()]);
    const family = [...known].filter((file) => file.endsWith('.json') && names.has(basename(file, '.json'))).sort();
    const workbook = toPosixPath(relative(root, path));
    plan.table = {
        ...matches[0],
        ...(projection && { projection: output }),
        workbook,
        sources: [...sources].sort(),
        outputs: family,
    };
    // Keep schema dependencies for verification. Shared Tables references alone do not imply JSON consumption.
    const schema = config.codeOut && toPosixPath(relative(root, resolve(root, config.codeOut, 'schema.ts')));
    const types = tables
        .filter((t) => index.modules.get(schema)?.exports.has(t.full_name))
        .map((t) => index.select(schema + '#' + t.full_name, command));
    const data = family.map((file) => (file === plan.file ? { ...plan } : index.select(file, command, family)));
    const all = [...data, ...types, ...(book ? [{ ...plan }] : [])];
    if (!all.length) all.push({ ...plan });
    const union = (read, items = all) => [...new Set(items.flatMap(read))].sort();
    const primary = data.filter(({ file }) => (output ? file === plan.file : sources.has(basename(file, '.json'))));
    plan.views = union((item) => item.views, data);
    plan.directViews = union((item) => item.views, primary);
    plan.relatedViews = plan.views.filter((view) => !plan.directViews.includes(view));
    plan.typeOnlyViews = union((item) => item.views, types).filter((view) => !plan.views.includes(view));
    plan.tests = union((item) => item.tests);
    plan.preview = union((item) => item.preview);
    if (command === 'test') return;
    if (command === 'impact') {
        plan.affected = union((item) => item.affected);
        if (book) plan.direct = family;
        return;
    }
    plan.author = [workbook];
    plan.hint = 'Edit the source workbook and regenerate the Luban outputs.';
    for (const key of ['review', 'generated', 'affected', 'registrations']) plan[key] = union((item) => item[key]);
    if (projections.length) plan.review = [...new Set([...plan.review, 'forge.config.json'])].sort();
    plan.generated = plan.generated.filter((file) => file !== workbook);
    plan.editor.prefabs = union((item) => item.editor.prefabs);
    const target = safeExample(workbook)
        ? workbook
        : /^[\p{L}\p{N}_. /-]+$/u.test(workbook)
          ? JSON.stringify(workbook)
          : undefined;
    plan.verify = [
        'npm run generate',
        ...(plan.tests.length && target ? ['npm run forge -- test ' + target] : []),
        'npm run verify',
        ...(plan.preview.length ? ['npm run test:preview'] : []),
    ];
    plan.steps = ['npm run forge -- table', ...plan.verify];
}

async function scenariosIn(root) {
    const available = [];
    for (const file of await walkFiles(resolve(root, 'tests/scenarios'), '.json')) {
        try {
            validateScenario(JSON.parse(await readFile(file, 'utf8')));
            available.push(toPosixPath(relative(root, file)));
        } catch {
            // Incomplete recordings should never appear as runnable examples.
        }
    }
    return available.sort();
}

async function suggestPopup(root, project, domain) {
    if (!domain) return;
    const { generateFeature } = await import('./new-feature.mjs');
    for (const slug of ['settings', 'preferences', 'help']) {
        const id = domain + '.' + slug;
        if (id.length > 64) continue;
        // Keep existing feature directories for their owners, even when they only contain notes.
        if (await stat(resolve(root, 'assets/code', domain, slug)).catch((error) => error.code !== 'ENOENT')) continue;
        const plan = await generateFeature(root, project, ['popup', id], { empty: true, 'dry-run': true });
        if (plan.ok) return 'npm run forge -- new popup ' + id + ' --empty --dry-run';
    }
}

/** A small, read-only inventory shared by project generation and CLI discovery. */
export async function projectFacts(root, project, declarations) {
    const layout = project.layout ?? {};
    const issue = layoutIssue(layout);
    if (issue) throw Error(issue);
    const domains = [...featureDomains(layout)];
    const defaultDomain = layout.defaultDomain ?? domains[0];
    const features = domains.map((domain) => ({
        domain,
        path: 'assets/code/' + domain,
        bundle: layout.features['assets/code/' + domain],
        resources: layout.resourceBundles?.['assets/res/' + domain],
    }));
    const pkg = JSON.parse(
        await readFile(resolve(root, 'package.json'), 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return '{}';
        }),
    );
    const boot = layout.boot ?? 'assets/boot';
    const entrypoints = [];
    for (const target of ['Bootstrap.scene', 'GameRoot.ts', 'Project.ts']) {
        const file = boot + '/' + target;
        if (await exists(root, file)) entrypoints.push(file);
    }
    const scenarios = await scenariosIn(root);
    const example = scenarios.find(safeExample);
    const domain =
        features.find((item) => item.domain === defaultDomain && item.resources)?.domain ??
        features.find((item) => item.resources)?.domain;
    const newPopup = await suggestPopup(root, project, domain);
    const home = project.preview?.home;
    if (safeExample(home) && !declarations) {
        declarations = (await auditGameBindings(root, project.gameBindings, undefined, layout)).declarations;
    }
    const commands = {
        discover: 'npm run --silent forge -- context',
        capabilities: 'npm run --silent forge -- capabilities',
        ...(safeExample(home) && declarations.get(home)?.entry && { plan: 'npm run forge -- plan ' + home }),
        ...(newPopup && { newPopup }),
        ...(example && { replay: 'npm run forge -- replay ' + example }),
        ...(safeExample(home) &&
            declarations.get(home)?.entry &&
            safeExample(project.preview.openButton) && {
                fuzz: 'npm run forge -- fuzz --seed 42 --rounds 8 --dry-run',
            }),
        validate: 'npm run forge -- validate --changed',
        verify: ['npm run generate', 'npm run verify'],
    };
    return {
        name: pkg.name,
        template: project.template ?? 'custom',
        creator: pkg.creator?.version ?? pkg.cocos?.version,
        node: pkg.engines?.node,
        defaultDomain,
        domains,
        features,
        resourceBundles: layout.resourceBundles ?? {},
        entrypoints,
        home,
        scenarios,
        commands,
    };
}

export async function projectContext(root, project, diagnostics) {
    const [aliases, audit] = await Promise.all([
        readProjectAliases(root, diagnostics),
        auditGameBindings(root, project.gameBindings, undefined, project.layout),
    ]);
    const facts = await projectFacts(root, project, audit.declarations);
    diagnostics.push(...audit.diagnostics);
    const views = [...audit.declarations.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    if (facts.home && !audit.declarations.get(facts.home)?.entry) {
        diagnostics.push(
            createDiagnostic('FORGE_CONTEXT_HOME_MISSING', 'Preview home is not registered: ' + facts.home, {
                file: 'forge.config.json',
            }),
        );
    }
    return {
        ...facts,
        views,
        aliases: Object.keys(aliases.importMap).sort(),
        luban: project.luban && {
            config: project.luban.conf,
            schema: project.luban.codeOut + '/schema.ts',
            data: project.luban.dataOut,
            routes: project.luban.dataRoutes ?? {},
        },
        rules: {
            assetsRoots: ['assets/forge', 'assets/boot', 'assets/code', 'assets/res'],
            maxSourceLines: 500,
            slice: ['Signal Store', 'ViewModel', 'Binding View'],
            creatorOnly: ['*.meta', '*.scene', '*.prefab'],
            generated: ['*Binding.ts', 'schema.ts', 'assets/res/**/config/*.json'],
        },
        guides: ['AGENTS.md', 'docs/development.md', 'docs/ai-tools.md'],
    };
}

export async function capabilities(root, project, catalog) {
    const { runForgeCli } = await import('./cli.mjs');
    const help = await runForgeCli(['--help'], root);
    const entries = catalog.surface();
    const facts = await projectFacts(root, project);
    return {
        ...help.summary,
        entries,
        kits: entries.filter((item) => item.entry.startsWith('@forge/kits/')).map((item) => item.entry),
        project: {
            template: facts.template,
            domains: facts.domains,
            scenarios: facts.scenarios,
            creatorTypes: await exists(root, 'temp/declarations/cc.d.ts'),
            editorConfig: await exists(root, 'funplay-cocos-mcp.config.json'),
            sourceTemplates: await exists(root, 'templates/README.md'),
            frameworkLock: await exists(root, 'forge.lock.json'),
        },
        editorCheck: 'npm run forge -- doctor --editor',
    };
}
