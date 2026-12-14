import type { ScopeContract } from '../../contracts';
import { ForgeError, forgeInvariant } from '../../core/errors.ts';

/** 在传入的作用域上登记清理。异步返回后用 scope.commit 提交变化。 */
export type FlowStep<T = void> = (scope: ScopeContract) => T | PromiseLike<T>;

export type FlowResult<T> = { readonly status: 'completed'; readonly value: T } | { readonly status: 'cancelled' };

export interface FlowHandle<T> {
    /** 取消立即结束等待，步骤抛出的异常由 result 拒绝报告。 */
    readonly result: Promise<FlowResult<T>>;
    /** 幂等。取消只影响本次流程，宿主任务通过 scope.onDispose 接收停止通知。 */
    cancel(): void;
}

type Steps = readonly FlowStep<unknown>[];
type Values<S extends Steps> = { [K in keyof S]: Awaited<ReturnType<S[K]>> };

function check(scope: ScopeContract): void {
    forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'Flow scope is disposed');
}

function invoke<T>(scope: ScopeContract, step: FlowStep<T>): Promise<T> {
    // 先把任务挂到作用域，再运行用户代码。同步取消时仍可通过父级的 whenSettled 等待底层结束。
    const work = Promise.resolve().then(() => {
        check(scope);
        return step(scope);
    });
    return scope.guardAsync(work);
}

/** 任务和回收同时出错时保留两条原因，避免清理异常覆盖首个失败。 */
async function within<T>(scope: ScopeContract, run: () => Promise<T>): Promise<T> {
    let result: T;
    try {
        result = await run();
    } catch (cause) {
        try {
            scope.dispose();
        } catch (cleanup) {
            throw new ForgeError('FORGE_FLOW_CLEANUP_FAILED', 'Flow and cleanup both failed', { cause, cleanup });
        }
        throw cause;
    }
    scope.dispose();
    return result;
}

/** 创建一个随 owner 取消的子流程。步骤在下一个微任务开始，成功、失败和取消都会释放作用域。 */
export function runFlow<T>(owner: ScopeContract, step: FlowStep<T>, label = 'flow'): FlowHandle<T> {
    const scope = owner.child(label);
    const cancellation = new Promise<FlowResult<T>>((resolve) => {
        scope.onDispose(() => resolve({ status: 'cancelled' }));
    });
    const completion = invoke(scope, step).then((value): FlowResult<T> => ({ status: 'completed', value }));
    const result = within(scope, () => Promise.race([completion, cancellation]));
    return { result, cancel: () => scope.dispose() };
}

/** 按顺序执行并返回结果元组。步骤共享流程作用域，后一步仍可使用前一步创建的临时资源。 */
export function sequence<S extends Steps>(...steps: S): FlowStep<Values<S>> {
    return async (scope) => {
        const results: unknown[] = [];
        for (const step of steps) {
            check(scope);
            results.push(await step(scope));
        }
        return results as Values<S>;
    };
}

/** 并行组内每个分支独占子作用域，组结束时统一释放。尚未返回的分支继续由父级跟踪。 */
function join(scope: ScopeContract, steps: Steps, first: boolean): Promise<unknown> {
    const group = scope.child(first ? 'race' : 'parallel');
    return within(group, () => {
        const tasks = steps.map((step, index) => invoke(group.child(String(index)), step));
        return first ? Promise.race(tasks) : Promise.all(tasks);
    });
}

/** 等待所有分支，结果顺序与参数顺序一致。任一分支失败会取消其他分支。 */
export function parallel<S extends Steps>(...steps: S): FlowStep<Values<S>> {
    return (scope) => join(scope, steps, false) as Promise<Values<S>>;
}

/** 按最先结束的分支返回或抛错，同时取消其他分支。 */
export function race<S extends readonly [FlowStep<unknown>, ...FlowStep<unknown>[]]>(
    ...steps: S
): FlowStep<Values<S>[number]> {
    forgeInvariant(steps.length > 0, 'FORGE_FLOW_EMPTY', 'race requires at least one step');
    return (scope) => join(scope, steps, true) as Promise<Values<S>[number]>;
}
