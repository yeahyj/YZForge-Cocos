/** 业务提供叶节点类型和判定函数。树可以直接保存为 JSON，也可以引用已加载的配表行。 */
export type Condition<R> =
    | { readonly rule: R }
    | { readonly all: readonly Condition<R>[] }
    | { readonly any: readonly Condition<R>[] }
    | { readonly not: Condition<R> };

/** path 中的数字是子条件下标，not 表示进入取反节点。expected 表示该叶节点需要满足的布尔值。 */
export type ConditionFailure<R> = {
    readonly path: readonly (number | 'not')[];
    readonly expected: boolean;
} & ({ readonly reason: 'rule'; readonly rule: R } | { readonly reason: 'empty-group' });

/** 通过时没有失败项。或分支一旦成功，先前试过的分支不会出现在诊断中。 */
export interface ConditionResult<R> {
    readonly passed: boolean;
    readonly failures: readonly ConditionFailure<R>[];
}

/**
 * 按声明顺序短路，适合传入读取信号的 test。collect 为 all 时收集不满足的各项，
 * 已足以通过的或分支仍会短路。空 all 成立，空 any 不成立。
 */
export function evaluateCondition<R>(
    condition: Condition<R>,
    test: (rule: R) => boolean,
    collect: 'first' | 'all' = 'first',
): ConditionResult<R> {
    const failures: ConditionFailure<R>[] = [];
    const path: (number | 'not')[] = [];

    function visit(node: Condition<R>, expected: boolean): boolean {
        if ('rule' in node) {
            if (test(node.rule) === expected) return true;
            if (collect === 'all' || failures.length === 0)
                failures.push({ reason: 'rule', rule: node.rule, expected, path: path.slice() });
            return false;
        }
        if ('not' in node) {
            path.push('not');
            const matched = visit(node.not, !expected);
            path.pop();
            return matched;
        }

        // 将取反下推到叶子。要让 all 不成立只需一个反例，要让 any 不成立必须全部不成立。
        const isAll = 'all' in node;
        const requireAll = isAll === expected;
        const children = isAll ? node.all : node.any;
        const start = failures.length;
        for (let i = 0; i < children.length; i++) {
            path.push(i);
            const matched = visit(children[i], expected);
            path.pop();
            if (requireAll) {
                if (!matched && collect === 'first') return false;
            } else if (matched) {
                failures.length = start;
                return true;
            }
        }
        if (requireAll) return failures.length === start;
        if (!children.length && (collect === 'all' || failures.length === 0))
            failures.push({ reason: 'empty-group', expected, path: path.slice() });
        return false;
    }

    return { passed: visit(condition, true), failures };
}
