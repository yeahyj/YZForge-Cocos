import type { ScopeContract } from '../../contracts';
import { forgeInvariant } from '../../core/errors.ts';
import { runFlow, type FlowHandle } from '../flow/index.ts';

/** scope 属于状态，transition 只属于本次切换。退出被取消时仍保留当前状态。 */
export interface StateTransition<Name extends string> {
    readonly name: Name;
    readonly from: Name | null;
    readonly to: Name | null;
    readonly scope: ScopeContract;
    readonly transition: ScopeContract;
}

export interface StateDefinition<Name extends string> {
    /** 未指定父状态时位于根层。 */
    readonly parent?: Name;
    /** 成功后状态生效。失败或取消会回收尚未生效的作用域。 */
    readonly enter?: (context: StateTransition<Name>) => void | PromiseLike<void>;
    /** 完成后才会释放当前状态。退出失败时可重试。 */
    readonly exit?: (context: StateTransition<Name>) => void | PromiseLike<void>;
}

type Active<Name extends string> = { name: Name; scope: ScopeContract };

/** 一次只执行一个切换。沿父链退出和进入，两个状态的公共祖先继续运行。 */
export class StateMachine<Name extends string> {
    private readonly owner: ScopeContract;
    private readonly states = new Map<Name, StateDefinition<Name>>();
    private readonly active: Active<Name>[] = [];
    private pending?: FlowHandle<void>;

    constructor(owner: ScopeContract, states: Readonly<Record<Name, StateDefinition<Name>>>) {
        for (const name of Object.keys(states) as Name[]) this.states.set(name, { ...states[name] });
        // 每个节点只验证一次，非法配置不会创建作用域。
        const checked = new Set<Name>();
        for (const root of this.states.keys()) {
            const seen = new Set<Name>();
            let name: Name | undefined = root;
            while (name !== undefined && !checked.has(name)) {
                forgeInvariant(!seen.has(name), 'FORGE_STATE_CYCLE', 'Cyclic parent at ' + name);
                seen.add(name);
                const node = this.states.get(name);
                forgeInvariant(node, 'FORGE_STATE_UNKNOWN', 'Unknown state ' + name);
                name = node.parent;
            }
            for (const item of seen) checked.add(item);
        }
        this.owner = owner.child('state-machine');
    }

    /** 已完成进入的最深层状态，初始或完全退出时为空。 */
    get current(): Name | null {
        return this.active[this.active.length - 1]?.name ?? null;
    }

    /** 判断状态或其祖先是否激活。 */
    is(name: Name): boolean {
        return this.active.some((item) => item.name === name);
    }

    get busy(): boolean {
        return this.pending !== undefined;
    }

    /** 切到目标状态。传 null 会依次等待全部退出钩子。取消后应先等本次 go 返回再发起下一次。 */
    async go(to: Name | null): Promise<'completed' | 'cancelled'> {
        forgeInvariant(!this.owner.disposed, 'FORGE_SCOPE_DISPOSED', 'State machine is disposed');
        forgeInvariant(!this.pending, 'FORGE_STATE_BUSY', 'A transition is already running');
        const from = this.current;
        if (from === to) return 'completed';
        const path: Name[] = [];
        if (to !== null) {
            forgeInvariant(this.states.has(to), 'FORGE_STATE_UNKNOWN', 'Unknown state ' + to);
            for (let name: Name | undefined = to; name !== undefined; name = this.states.get(name)!.parent)
                path.push(name);
            path.reverse();
        }
        this.pending = runFlow(this.owner, (scope) => this.move(path, from, to, scope), 'transition');
        try {
            await this.pending.result;
            // 构建目标路径后、Promise 通知调用方前仍可能收到取消。已经生效的切换不能报告为失败。
            return !this.owner.disposed && this.current === to ? 'completed' : 'cancelled';
        } finally {
            this.pending = undefined;
        }
    }

    private async move(path: Name[], from: Name | null, to: Name | null, transition: ScopeContract): Promise<void> {
        let common = 0;
        while (common < path.length && path[common] === this.active[common]?.name) common++;
        while (this.active.length > common) {
            const { name, scope } = this.active[this.active.length - 1];
            const exit = this.states.get(name)!.exit;
            if (exit) await exit({ name, scope, from, to, transition });
            if (transition.disposed) return;
            scope.dispose();
            if (transition.disposed) return;
        }
        for (let index = common; index < path.length; index++) {
            forgeInvariant(this.active.length === index, 'FORGE_SCOPE_DISPOSED', 'Parent released during transition');
            const name = path[index];
            const parent = this.active[index - 1]?.scope ?? this.owner;
            const scope = parent.child(name);
            const discard = transition.onDispose(() => scope.dispose());
            const enter = this.states.get(name)!.enter;
            if (enter) await enter({ name, scope, from, to, transition });
            if (transition.disposed) return;
            forgeInvariant(!scope.disposed, 'FORGE_SCOPE_DISPOSED', 'State released during entry');
            discard();
            const item = { name, scope };
            scope.onDispose(() => {
                if (this.active[index] === item) this.active.length = index;
            });
            this.active.push(item);
        }
    }

    /** 中止仍在等待的切换，保留最后一个完整进入且尚未退出的状态。 */
    cancel(): void {
        this.pending?.cancel();
    }

    /** 立即回收所有作用域。需要等待退出钩子时应先 await go(null)。 */
    dispose(): void {
        this.owner.dispose();
    }
}
