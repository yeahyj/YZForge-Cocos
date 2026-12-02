import { ForgeError } from '../core/errors';

interface ChildHierarchy<T> {
    getChildByName(name: string): T | null;
}
export interface RelativeNodeBinding {
    readonly path: string;
    find<T extends ChildHierarchy<T>>(root: T): T | null;
    find<T extends ChildHierarchy<T>>(root: T | null | undefined): T | null | undefined;
    require<T extends ChildHierarchy<T>>(root: T): T;
}

/** Generated selectors carry pre-tokenized, audited segments. Dynamic clones are resolved against the current root. */
export function defineNodeBinding(parts: readonly string[]): RelativeNodeBinding {
    const segments = Object.freeze(parts.slice());
    const path = segments.join('/');
    function find<T extends ChildHierarchy<T>>(root: T): T | null;
    function find<T extends ChildHierarchy<T>>(root: T | null | undefined): T | null | undefined;
    function find<T extends ChildHierarchy<T>>(root: T | null | undefined): T | null | undefined {
        if (!root) return undefined;
        let node: T | null = root;
        for (const name of segments) {
            node = node.getChildByName(name);
            if (!node) return null;
        }
        return node;
    }
    return Object.freeze({
        path,
        find,
        require<T extends ChildHierarchy<T>>(root: T): T {
            const node = find(root);
            if (!node) throw new ForgeError('FORGE_BINDING_NODE_MISSING', 'Missing bound child ' + path, { path });
            return node;
        },
    });
}

export function findRuntimeChild<T extends ChildHierarchy<T>>(root: T, name: string, kind: 'name' | 'path'): T | null;
export function findRuntimeChild<T extends ChildHierarchy<T>>(
    root: T | null | undefined,
    name: string,
    kind: 'name' | 'path',
): T | null | undefined;
export function findRuntimeChild<T extends ChildHierarchy<T>>(
    root: T | null | undefined,
    name: string,
    kind: 'name' | 'path',
): T | null | undefined {
    if (!root) return undefined;
    if (kind === 'name') return root.getChildByName(name);
    let node: T | null = root;
    for (const segment of name.split('/').filter(Boolean)) {
        node = node.getChildByName(segment);
        if (!node) return null;
    }
    return node;
}
