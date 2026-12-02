import { relative } from 'node:path';
import { createDiagnostic, toPosixPath } from './diagnostics.mjs';

/** ES modules evaluate their static dependencies before executing the importing module. */
export function auditEagerImports(root, importsByFile, resolveTarget) {
    const diagnostics = [];
    const visited = new Set();
    const active = new Map();
    const path = [];
    function visit(file) {
        visited.add(file);
        active.set(file, path.length);
        path.push(file);
        for (const edge of importsByFile.get(file)) {
            if (edge.typeOnly || !edge.eager) continue;
            const target = resolveTarget(file, edge.spec);
            if (!importsByFile.has(target)) continue;
            if (active.has(target)) {
                const chain = path.slice(active.get(target)).concat(target);
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_EAGER_IMPORT_CYCLE',
                        chain.map((name) => toPosixPath(relative(root, name))).join(' -> '),
                        { root, file, line: edge.line, column: edge.column },
                    ),
                );
            } else if (!visited.has(target)) visit(target);
        }
        path.pop();
        active.delete(file);
    }
    for (const file of importsByFile.keys()) if (!visited.has(file)) visit(file);
    return diagnostics;
}
