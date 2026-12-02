import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDiagnostic } from './diagnostics.mjs';

export function projectExtension(root, project) {
    return project.extension ? import(pathToFileURL(resolve(root, project.extension)).href) : undefined;
}

export async function checkProjectArtifacts(root, project, cli) {
    const diagnostics = [];
    async function compare(path, expected, code) {
        const file = resolve(root, path);
        const actual = await readFile(file, 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
        if (actual?.replaceAll('\r\n', '\n') !== expected) {
            diagnostics.push(createDiagnostic(code, `Missing or stale generated output: ${path}`, { root, file }));
        }
    }
    for (const binding of project.bindings ?? []) {
        const report = await cli(['bind', '--prefab', binding.prefab, '--class', binding.class, '--stdout'], root);
        diagnostics.push(...report.diagnostics);
        if (report.ok) {
            if (!report.summary.fieldCount)
                diagnostics.push(createDiagnostic('FORGE_BINDING_EMPTY', `No bound fields in ${binding.prefab}`));
            await compare(binding.out, report.summary.source, 'FORGE_BINDING_STALE');
        }
    }
    return diagnostics;
}
