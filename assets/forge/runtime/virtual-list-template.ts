import type { NodeHostAdapter, RuntimeNode } from './node-host';
import { forgeInvariant } from '../core/errors.ts';
/** 优先使用明确指定的模板节点，其次按名称找直接子节点。未指定时取第一个未激活的子节点，再回退到首个子节点。 */
export function resolveEmbeddedTemplate<TNode extends RuntimeNode>(
    host: Pick<NodeHostAdapter<TNode>, 'getChildren' | 'getName' | 'getActive'>,
    contentNode: TNode,
    explicitNode?: TNode,
    templateName?: string,
): TNode {
    if (explicitNode !== undefined) {
        return explicitNode;
    }
    const children = host.getChildren(contentNode);
    if (templateName) {
        const byName = children.find((c) => host.getName(c) === templateName);
        forgeInvariant(
            byName !== undefined,
            'FORGE_VIRTUAL_LIST_TEMPLATE_MISSING',
            `Embedded template child "${templateName}" not found under Content`,
        );
        return byName;
    }
    const inactive = children.find((c) => !host.getActive(c));
    if (inactive !== undefined) {
        return inactive;
    }
    const fallback = children[0];
    forgeInvariant(
        fallback !== undefined,
        'FORGE_VIRTUAL_LIST_TEMPLATE_MISSING',
        'Embedded-template mode requires a template child node inside Content',
    );
    return fallback;
}
