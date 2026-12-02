import { resolve } from 'node:path';
import { createDiagnostic } from './diagnostics.mjs';

/** Serialized references must point at the authored descendants of the same view. */
export function validatePrefabRoles(root, file, records, entries, scriptNames) {
    const diagnostics = [];
    const seen = new Set();
    for (const component of records) {
        const type = scriptNames.get(component.__type__);
        if (!type || !entries[type]) continue;
        seen.add(type);
        const anchor = component.node?.__id__;
        for (const [name, path] of Object.entries(entries[type])) {
            let index = anchor;
            for (const segment of path.split('/').filter(Boolean)) {
                index = records[index]?._children?.find((ref) => records[ref.__id__]?._name === segment)?.__id__;
            }
            if (index === undefined || component[name]?.__id__ !== index)
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_PREFAB_ROLE_INVALID',
                        type + '.' + name + ' must reference ' + (path || 'the view root'),
                        { root, file: resolve(root, file), line: 1, column: 1 },
                    ),
                );
        }
        if (component.forgePanel && component.forgePanel.__id__ === component.forgeMaskHost?.__id__)
            diagnostics.push(
                createDiagnostic('FORGE_PREFAB_ROLE_INVALID', type + ' cannot animate its mask host', {
                    root,
                    file: resolve(root, file),
                    line: 1,
                    column: 1,
                }),
            );
    }
    for (const type of Object.keys(entries))
        if (!seen.has(type))
            diagnostics.push(
                createDiagnostic('FORGE_PREFAB_ROLE_INVALID', 'View component missing: ' + type, {
                    root,
                    file: resolve(root, file),
                    line: 1,
                    column: 1,
                }),
            );
    return diagnostics;
}
