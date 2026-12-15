import { ForgeError } from '../core/errors.ts';

/** 相对节点选择器需要的最小层级查询能力。 */
interface ChildHierarchy<T> {
    /** 在直接子节点中按名称查找，缺失时返回 null。 */
    getChildByName(name: string): T | null;
}
/** 预制体生成器创建的相对节点选择器，可在对应预制体的多个实例上复用。 */
export interface RelativeNodeBinding {
    /** 供诊断使用的相对层级路径。 */
    readonly path: string;
    /** 从给定根节点查找目标，缺失返回 null，未提供根节点时返回 undefined。 */
    find<T extends ChildHierarchy<T>>(root: T): T | null;
    /** 从给定根节点查找目标，缺失返回 null，未提供根节点时返回 undefined。 */
    find<T extends ChildHierarchy<T>>(root: T | null | undefined): T | null | undefined;
    /** 从根节点取得必需节点，找不到时抛出含路径的错误。 */
    require<T extends ChildHierarchy<T>>(root: T): T;
}

/** 根据已生成的节点名片段创建可复用选择器。业务视图优先使用生成 Binding 中的属性。 */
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

/** 在动态节点树上按名称或相对路径查找。子节点不存在返回 null，未传根节点时返回 undefined。 */
export function findRuntimeChild<T extends ChildHierarchy<T>>(root: T, name: string, kind: 'name' | 'path'): T | null;
/** 在动态节点树上按名称或相对路径查找。子节点不存在返回 null，未传根节点时返回 undefined。 */
export function findRuntimeChild<T extends ChildHierarchy<T>>(
    root: T | null | undefined,
    name: string,
    kind: 'name' | 'path',
): T | null | undefined;
/** 在动态节点树上按名称或相对路径查找。子节点不存在返回 null，未传根节点时返回 undefined。 */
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
