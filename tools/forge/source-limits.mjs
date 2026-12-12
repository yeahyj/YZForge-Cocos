import { glob, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

import { createSourceWorkspace } from './module-resolution.mjs';
import { generatedBindingHeader } from './view-bindings.mjs';
import { readForgeProjectConfig } from './project-files.mjs';

export async function auditSourceLimits(root, workspace = createSourceWorkspace()) {
    let limits = { generated: [] };
    try {
        limits = JSON.parse(await readFile(resolve(root, 'project-settings/source-limits.json'), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const generated = new Set(limits.generated);
    const project = await readForgeProjectConfig(root);
    if (project.luban?.codeOut) generated.add(toPosixPath(project.luban.codeOut).replace(/\/+$/, '') + '/schema.ts');

    const diagnostics = [];
    for await (const entry of glob(
        [
            '{assets,tests,examples,tools}/**/*.ts',
            'tools/**/*.{mjs,cjs}',
            'extensions/forge-release/**/*.cjs',
            'eslint.config.mjs',
        ],
        { cwd: root },
    )) {
        const path = toPosixPath(entry);
        if (generated.has(path)) continue;
        const source = await workspace.text(resolve(root, path));
        if (path.endsWith('Binding.ts') && source.startsWith(generatedBindingHeader)) continue;
        const count = source ? source.trimEnd().split(/\r?\n/).length : 0;
        const allowed = 500;
        if (count > allowed) {
            diagnostics.push(
                createDiagnostic('FORGE_FILE_TOO_LARGE', `${path} has ${count} lines (limit ${allowed})`, {
                    root,
                    file: resolve(root, path),
                    hint: 'Extract a distinct responsibility into a separate module.',
                    line: allowed + 1,
                    column: 1,
                }),
            );
        }
    }
    return diagnostics;
}
