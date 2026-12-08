import { glob, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

import { createSourceWorkspace } from './module-resolution.mjs';
import { generatedBindingHeader } from './view-bindings.mjs';

export async function auditSourceLimits(root, workspace = createSourceWorkspace()) {
    let limits = { generated: [] };
    try {
        limits = JSON.parse(await readFile(resolve(root, 'project-settings/source-limits.json'), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const generated = new Set(limits.generated);
    const project = JSON.parse(
        await readFile(resolve(root, 'forge.config.json'), 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return '{}';
            throw error;
        }),
    );
    const lubanCodePrefix = project.luban?.codeOut
        ? `${toPosixPath(project.luban.codeOut).replace(/\/+$/, '')}/`
        : null;

    const diagnostics = [];
    for await (const entry of glob(['{assets,tests,examples,tools}/**/*.ts', 'tools/**/*.mjs'], { cwd: root })) {
        const path = toPosixPath(entry);
        if (generated.has(path) || (lubanCodePrefix && path.startsWith(lubanCodePrefix))) continue;
        const source = await workspace.text(resolve(root, path));
        if (path.endsWith('Binding.ts') && source.startsWith(generatedBindingHeader)) continue;
        const count = source ? source.trimEnd().split(/\r?\n/).length : 0;
        const allowed = 500;
        if (count > allowed) {
            diagnostics.push(
                createDiagnostic('FORGE_FILE_TOO_LARGE', `${path} has ${count} lines (limit ${allowed})`, {
                    root,
                    file: resolve(root, path),
                    severity: 'info',
                    line: allowed + 1,
                    column: 1,
                }),
            );
        }
    }
    return diagnostics;
}
