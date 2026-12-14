import { assertSyncFunction, assertSyncValue, forgeInvariant } from '../../core/errors.ts';

/** 纯同步命令。返回新状态，返回原引用表示没有变化。 */
export type CommandReducer<State, Command> = (state: Readonly<State>, command: Command) => State;

/** 保存有限数量的不可变历史状态。撤销与重做只移动游标，不会重复执行命令。 */
export class CommandHistory<State, Command> {
    private readonly snapshots: State[];
    private cursor = 0;
    private executing = false;

    /** limit 是最多可撤销的步数，默认 100。状态由调用方按不可变值管理。 */
    constructor(
        initial: State,
        private readonly reduce: CommandReducer<State, Command>,
        private readonly limit = 100,
    ) {
        forgeInvariant(
            Number.isSafeInteger(limit) && limit > 0,
            'FORGE_COMMAND_LIMIT',
            'Expected a positive history limit',
        );
        assertSyncFunction(reduce, 'CommandHistory');
        this.snapshots = [assertSyncValue(initial, 'CommandHistory initial state')];
    }

    get state(): Readonly<State> {
        return this.snapshots[this.cursor];
    }
    get canUndo(): boolean {
        return this.cursor > 0;
    }
    get canRedo(): boolean {
        return this.cursor + 1 < this.snapshots.length;
    }

    private assertIdle(): void {
        forgeInvariant(!this.executing, 'FORGE_COMMAND_BUSY', 'Cannot modify history from inside its reducer');
    }

    /** 执行一个命令。撤销后执行新的有效命令会丢弃原重做分支。 */
    execute(command: Command): Readonly<State> {
        return this.group([command]);
    }

    /** 整组只占一次撤销。任何一步抛错都保留原游标和重做分支。 */
    group(commands: readonly Command[]): Readonly<State> {
        this.assertIdle();
        this.executing = true;
        try {
            let next = this.snapshots[this.cursor];
            for (const command of commands)
                next = assertSyncValue(this.reduce(next, command), 'CommandHistory reducer');
            if (Object.is(this.state, next)) return next;
            this.snapshots.length = this.cursor + 1;
            this.snapshots.push(next);
            if (this.cursor === this.limit) this.snapshots.shift();
            else this.cursor++;
            return next;
        } finally {
            this.executing = false;
        }
    }

    /** 没有更早的记录时保留原状态。 */
    undo(): Readonly<State> {
        this.assertIdle();
        if (this.canUndo) this.cursor--;
        return this.state;
    }

    /** 没有可重做的记录时保留原状态。 */
    redo(): Readonly<State> {
        this.assertIdle();
        if (this.canRedo) this.cursor++;
        return this.state;
    }

    /** 用新起点替换历史。省略参数时保留当前状态。 */
    reset(...args: [] | [initial: State]): void {
        this.assertIdle();
        const initial = args.length ? args[0] : this.snapshots[this.cursor];
        this.snapshots[0] = assertSyncValue(initial, 'CommandHistory reset');
        this.snapshots.length = 1;
        this.cursor = 0;
    }
}
