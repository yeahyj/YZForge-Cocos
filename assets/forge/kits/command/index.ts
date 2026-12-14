import type { ScopeContract, ReadonlySignal, NotPromise } from '../../core/contracts-lifecycle';
import { signal, batch } from '../../core/signals.ts';
import { isDraftVisible, readSignalDraft, stageSignalWrite, withCommittedSignals } from '../../core/signal-draft.ts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from '../../core/errors.ts';

/** 纯同步命令。返回新状态，返回原引用表示没有变化。 */
export type CommandReducer<State, Command> = (state: Readonly<State>, command: Command) => State;

type HistoryState<State> = { snapshots: State[]; cursor: number };

/** 保存有限数量的不可变历史状态。撤销与重做只移动游标，不会重复执行命令。 */
export class CommandHistory<State, Command> {
    private committed: HistoryState<State>;
    private readonly draft = {
        write: (history: HistoryState<State>) => {
            this.committed = history;
        },
    };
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
        this.committed = { snapshots: [assertSyncValue(initial, 'CommandHistory initial state')], cursor: 0 };
    }

    // 每个事务首次写入时只复制历史索引，状态仍按不可变值共享。回滚时草稿与信号一起丢弃。
    private history(edit = false): HistoryState<State> {
        if (!isDraftVisible()) return this.committed;
        const current = readSignalDraft(this.draft, this.committed);
        if (!edit || current !== this.committed) return current;
        const next = { snapshots: current.snapshots.slice(), cursor: current.cursor };
        stageSignalWrite(this.draft, next);
        return next;
    }

    get state(): Readonly<State> {
        const { snapshots, cursor } = this.history();
        return snapshots[cursor];
    }
    get canUndo(): boolean {
        return this.history().cursor > 0;
    }
    get canRedo(): boolean {
        const { snapshots, cursor } = this.history();
        return cursor + 1 < snapshots.length;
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
            const { snapshots, cursor } = this.history();
            let next = snapshots[cursor];
            for (const command of commands)
                next = assertSyncValue(this.reduce(next, command), 'CommandHistory reducer');
            if (Object.is(snapshots[cursor], next)) return next;
            const history = this.history(true);
            history.snapshots.length = cursor + 1;
            history.snapshots.push(next);
            if (cursor === this.limit) history.snapshots.shift();
            else history.cursor++;
            return next;
        } finally {
            this.executing = false;
        }
    }

    /** 没有更早的记录时保留原状态。 */
    undo(): Readonly<State> {
        this.assertIdle();
        if (this.canUndo) this.history(true).cursor--;
        return this.state;
    }

    /** 没有可重做的记录时保留原状态。 */
    redo(): Readonly<State> {
        this.assertIdle();
        if (this.canRedo) this.history(true).cursor++;
        return this.state;
    }

    /** 用新起点替换历史。省略参数时保留当前状态。 */
    reset(...args: [] | [initial: State]): void {
        this.assertIdle();
        const history = this.history(true);
        const initial = args.length ? args[0] : history.snapshots[history.cursor];
        history.snapshots[0] = assertSyncValue(initial, 'CommandHistory reset');
        history.snapshots.length = 1;
        history.cursor = 0;
    }
}

/** 将不可变命令历史接入 Signal。作用域结束时释放历史，并保留最后展示值。 */
export class CommandStore<State, Command> {
    private active?: { owner: ScopeContract; history: CommandHistory<State, Command> };
    private readonly value;
    private readonly undoable = signal(false);
    private readonly redoable = signal(false);
    /** 当前状态及历史游标在同一次 batch 中发布。 */
    readonly state: ReadonlySignal<Readonly<State>>;
    readonly canUndo: ReadonlySignal<boolean> = this.undoable;
    readonly canRedo: ReadonlySignal<boolean> = this.redoable;
    constructor(owner: ScopeContract, initial: NotPromise<State>, reduce: CommandReducer<State, Command>, limit = 100) {
        this.active = { owner, history: new CommandHistory<State, Command>(initial, reduce, limit) };
        this.value = signal<State>(initial);
        this.state = this.value;
        owner.onDispose(() => {
            this.active = undefined;
            const close = () => {
                this.undoable.set(false);
                this.redoable.set(false);
            };
            // 作用域关闭不可回滚，草稿提交和回滚后都必须禁用历史操作。
            if (isDraftVisible()) {
                close();
                withCommittedSignals(() => batch(close));
            } else batch(close);
        });
    }
    private apply(operation: (history: CommandHistory<State, Command>) => void) {
        // Scope 先标记整棵子树关闭，再运行子节点与本层清理。
        if (!this.active || this.active.owner.disposed) return;
        const { owner, history } = this.active;
        operation(history);
        if (owner.disposed) return;
        batch(() => {
            this.value.set(history.state as NotPromise<State>);
            this.undoable.set(history.canUndo);
            this.redoable.set(history.canRedo);
        });
    }
    /** 执行一个命令，关闭后的输入自动忽略。 */
    execute(command: Command) {
        this.apply((h) => h.execute(command));
    }
    /** 整组只占一步，失败保留原状态和重做分支。 */
    group(commands: readonly Command[]) {
        this.apply((h) => h.group(commands));
    }
    /** 回到上一状态。 */
    undo() {
        this.apply((h) => h.undo());
    }
    /** 重新应用已撤销的状态。 */
    redo() {
        this.apply((h) => h.redo());
    }
    /** 替换起点，清空历史。 */
    reset(initial: NotPromise<State>) {
        this.apply((h) => h.reset(initial));
    }
}
