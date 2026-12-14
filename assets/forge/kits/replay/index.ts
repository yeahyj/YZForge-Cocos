import type { ScopeContract } from '../../core/contracts-lifecycle';
import { assertSyncFunction, assertSyncValue, ForgeError, forgeInvariant } from '../../core/errors.ts';
import { computeChecksum } from '../../core/storage-envelope.ts';
import { replayTrace, type TraceFrame, type TraceSnapshot, type TraceStep } from '../simulation/replay.ts';

const format = 'forge-replay-v3';

// 只有本模块录制且深冻结的快照可复用状态摘要。校验时仍逐步重算规则并核对时刻、种子和输入。
const checkpointDigests = new WeakMap<object, string>();

/** 状态和输入是冻结的 JSON 值。index 从整段记录的第 0 步计算，跳转到快照也不会重置。 */
export type ReplayReducer<State, Action> = (state: Readonly<State>, action: Action, frame: TraceFrame) => State;

/** 可随 JSON 持久化。第 0 个快照是初始状态，之后每 interval 个动作保存一份。 */
export interface Replay<State, Action> {
    readonly format: typeof format;
    readonly interval: number;
    readonly steps: readonly TraceStep<Action>[];
    readonly snapshots: readonly TraceSnapshot<State>[];
    /** 下标是已经执行的动作数量。校验内容包括本步输入、时刻、随机状态和结果。 */
    readonly checksums: readonly string[];
}

function invalidData(): never {
    throw new ForgeError('FORGE_REPLAY_DATA', 'Expected finite JSON values, dense arrays and plain data objects');
}

// 每次录制、验证或跳转独立缓存状态。输入按 JSON 值复制，不能与状态共享叶子。
class ReplayValues {
    private readonly leaves = new WeakMap<object, { pass: object; hash?: string }>();

    /** 每步按相同顺序构建 JSON 值树。只跟踪当前祖先，允许共享引用但每次独立复制。 */
    private canonical(value: unknown, input: boolean, ancestors: Set<object>, pass: object): unknown {
        if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
        if (typeof value === 'number') {
            if (!Number.isFinite(value)) invalidData();
            forgeInvariant(
                input || !Object.is(value, -0),
                'FORGE_REPLAY_DATA',
                'Normalize negative zero in replay state',
            );
            return value === 0 ? 0 : value;
        }
        if (typeof value !== 'object' || ancestors.has(value)) invalidData();
        const cached = input ? undefined : this.leaves.get(value);
        if (cached && cached.pass !== pass) {
            cached.pass = pass;
            return value;
        }
        ancestors.add(value);
        let leaf = true;
        const read = (key: string) => {
            // 只接受 JSON 能保留的自有数据属性。拒绝访问器，避免读取过程本身改变结果。
            const field = Object.getOwnPropertyDescriptor(value, key);
            if (!field?.enumerable || !('value' in field)) invalidData();
            if (field.value !== null && typeof field.value === 'object') leaf = false;
            return this.canonical(field.value, input, ancestors, pass);
        };
        const keys = Reflect.ownKeys(value);
        let copy: object;
        if (Array.isArray(value)) {
            if (keys.length !== value.length + 1) invalidData();
            const items = new Array<unknown>(value.length);
            for (let i = 0; i < items.length; i++) items[i] = read(String(i));
            copy = items;
        } else {
            const prototype = Object.getPrototypeOf(value);
            if (prototype !== Object.prototype && prototype !== null) invalidData();
            if (keys.some((key) => typeof key !== 'string')) invalidData();
            copy = Object.fromEntries((keys as string[]).sort().map((key) => [key, read(key)]));
        }
        ancestors.delete(value);
        if (leaf && !input) this.leaves.set(copy, { pass });
        return Object.freeze(copy);
    }

    capture<T>(value: T, input = false): T {
        return this.canonical(value, input, new Set(), {}) as T;
    }

    snapshot<State>(value: TraceSnapshot<State>): TraceSnapshot<State> {
        forgeInvariant(value && typeof value === 'object', 'FORGE_REPLAY_FORMAT', 'Missing replay snapshot');
        const snapshot = this.capture(value);
        forgeInvariant(snapshot.state !== undefined, 'FORGE_REPLAY_FORMAT', 'Missing snapshot state');
        return snapshot;
    }

    steps<Action>(steps: readonly TraceStep<Action>[]): readonly TraceStep<Action>[] {
        const inputs = this.capture(steps, true);
        for (const step of inputs)
            forgeInvariant(step && step.action !== undefined, 'FORGE_REPLAY_FORMAT', 'Missing replay action');
        return inputs;
    }

    // 组合固定宽度的子校验值，避免每个动作重新序列化整个实体集合。
    private readonly digest = (value: unknown): string => {
        if (value === null || typeof value !== 'object') return computeChecksum('p' + JSON.stringify(value));
        const cached = this.leaves.get(value);
        if (cached) return (cached.hash ??= computeChecksum('v' + JSON.stringify(value)));
        if (Array.isArray(value)) return computeChecksum('a' + value.map(this.digest).join(''));
        return computeChecksum(
            'o' +
                Object.entries(value)
                    .map(([key, item]) => JSON.stringify(key) + this.digest(item))
                    .join(''),
        );
    };

    checksum<State, Action>(snapshot: TraceSnapshot<State>, step?: TraceStep<Action>, save = false): string {
        const hash = checkpointDigests.get(snapshot) ?? this.digest(snapshot.state);
        if (save) checkpointDigests.set(snapshot, hash);
        return computeChecksum(JSON.stringify([snapshot.atMs, snapshot.seed, hash, step ?? null]));
    }
}

/** replayTrace 的下标相对当前切片。向上层报告整段记录的动作位置。 */
function traceFailure(error: unknown, offset: number): never {
    if (!(error instanceof ForgeError) || typeof error.details?.index !== 'number') throw error;
    const index = error.details.index + offset;
    const { phase, cause } = error.details;
    if (error.code === 'FORGE_TRACE_STEP' && cause instanceof ForgeError) {
        if (cause.code === 'FORGE_REPLAY_DATA')
            throw new ForgeError(cause.code, 'Invalid replay state at step ' + index, { index, cause });
        if (phase === 'assertStep') throw cause;
    }
    if (offset && (error.code === 'FORGE_TRACE_STEP' || error.code === 'FORGE_TRACE_TIME')) {
        const message = error.code === 'FORGE_TRACE_TIME' ? 'Invalid absolute time' : 'Replay reducer failed';
        throw new ForgeError(error.code, message + ' at step ' + index, { ...error.details, index });
    }
    throw error;
}

interface ReplayOperation<S, A> {
    readonly start: TraceSnapshot<S>;
    readonly inputs: readonly TraceStep<A>[];
    readonly values: ReplayValues;
    readonly reduce: ReplayReducer<S, A>;
    readonly visit: (s: TraceSnapshot<S>, index: number) => void;
}

/** 记录、完整验证和跳转共用一步执行逻辑。快照间隔只影响存储与跳转成本。 */
function run<State, Action>(
    op: ReplayOperation<State, Action>,
    offset = 0,
    initial = op.start,
    steps = op.inputs,
): TraceSnapshot<State> {
    const { values, reduce, visit } = op;
    assertSyncFunction(reduce, 'Replay reducer');
    try {
        return replayTrace(
            initial,
            steps,
            (state, action, frame) => {
                const absolute = offset ? { ...frame, index: offset + frame.index } : frame;
                return values.capture(assertSyncValue(reduce(state, action, absolute), 'Replay reducer'));
            },
            (snapshot, i) => visit(snapshot, offset + i),
        );
    } catch (error) {
        traceFailure(error, offset);
    }
}

/** 从初始快照执行输入轨迹，保存校验值和周期快照。输入可以直接使用 InputRouter.record 的 steps。 */
function prepareRecord<State, Action>(
    initial: TraceSnapshot<State>,
    steps: readonly TraceStep<Action>[],
    reduce: ReplayReducer<State, Action>,
    interval = 60,
) {
    forgeInvariant(
        Number.isSafeInteger(interval) && interval > 0,
        'FORGE_REPLAY_INTERVAL',
        'Expected a positive snapshot interval',
    );
    const values = new ReplayValues();
    const start = values.snapshot(initial);
    const inputs = values.steps(steps);
    const checksums = [values.checksum(start)];
    const snapshots = [start];
    const visit = (snapshot: TraceSnapshot<State>, index: number) => {
        const checkpoint = (index + 1) % interval === 0;
        if (checkpoint) snapshots.push(Object.freeze(snapshot));
        checksums.push(values.checksum(snapshot, inputs[index], checkpoint));
    };
    return {
        start,
        values,
        inputs,
        reduce,
        visit,
        finish: (): Replay<State, Action> =>
            Object.freeze({
                format,
                interval,
                steps: inputs,
                snapshots: Object.freeze(snapshots),
                checksums: Object.freeze(checksums),
            }),
    };
}

function check<State, Action>(
    values: ReplayValues,
    tape: Replay<State, Action>,
    count: number,
    snapshot: TraceSnapshot<State>,
    step?: TraceStep<Action>,
): void {
    const actual = values.checksum(snapshot, step);
    const expected = tape.checksums[count];
    if (actual !== expected)
        throw new ForgeError('FORGE_REPLAY_DIVERGED', 'Replay diverged after ' + count + ' actions', {
            index: count - 1,
            atMs: snapshot.atMs,
            expected,
            actual,
        });
}

function preparePlay<State, Action>(tape: Replay<State, Action>, reduce: ReplayReducer<State, Action>, seek?: number) {
    forgeInvariant(
        tape?.format === format &&
            Number.isSafeInteger(tape.interval) &&
            tape.interval > 0 &&
            Array.isArray(tape.steps) &&
            Array.isArray(tape.snapshots) &&
            Array.isArray(tape.checksums) &&
            tape.steps.length + 1 === tape.checksums.length &&
            tape.snapshots.length === 1 + Math.floor(tape.steps.length / tape.interval),
        'FORGE_REPLAY_FORMAT',
        'Invalid replay format or snapshot count',
    );
    const count = seek ?? tape.steps.length;
    forgeInvariant(
        Number.isSafeInteger(count) && count >= 0 && count <= tape.steps.length,
        'FORGE_REPLAY_RANGE',
        'Seek position is outside this replay',
    );
    const slot = seek === undefined ? 0 : Math.floor(count / tape.interval);
    const offset = slot * tape.interval;
    const values = new ReplayValues();
    const initial = values.snapshot<State>(tape.snapshots[slot]);
    check(values, tape, offset, initial, offset ? values.capture(tape.steps[offset - 1], true) : undefined);
    const steps = values.steps<Action>(seek === undefined ? tape.steps : tape.steps.slice(offset, count));
    const visit = (snapshot: TraceSnapshot<State>, index: number) => {
        const completed = index + 1;
        const step = steps[index - offset];
        check(values, tape, completed, snapshot, step);
        if (completed % tape.interval === 0) {
            const saved = tape.snapshots[completed / tape.interval];
            check(values, tape, completed, checkpointDigests.has(saved) ? saved : values.snapshot(saved), step);
        }
    };
    return { start: initial, inputs: steps, values, reduce, offset, visit };
}

/** 从头重新计算并检查每一步及全部已存快照。即使之后结果重新一致也会报告最早分歧。 */
export function verifyReplay<State, Action>(
    tape: Replay<State, Action>,
    reduce: ReplayReducer<State, Action>,
): TraceSnapshot<State> {
    const op = preparePlay(tape, reduce);
    return run(op, op.offset);
}

/** 从最近快照快进到已执行 count 个动作的位置。跳过的历史由调用方预先用 verifyReplay 核对。 */
export function seekReplay<State, Action>(
    tape: Replay<State, Action>,
    count: number,
    reduce: ReplayReducer<State, Action>,
): TraceSnapshot<State> {
    const op = preparePlay(tape, reduce, count);
    return run(op, op.offset);
}

/** 从初始状态同步录制，interval 为相邻快照的动作间隔。 */
export function recordReplay<State, Action>(
    initial: TraceSnapshot<State>,
    steps: readonly TraceStep<Action>[],
    reduce: ReplayReducer<State, Action>,
    interval = 60,
): Replay<State, Action> {
    const op = prepareRecord(initial, steps, reduce, interval);
    run(op);
    return op.finish();
}

/** 长回放可以分批让出主线程。宿主可传入下一帧等待函数及当前作用域。 */
export interface ReplaySchedule {
    readonly batchSize?: number;
    readonly yieldFrame?: (completed: number) => PromiseLike<void>;
    readonly owner?: Pick<ScopeContract, 'disposed' | 'onDispose'>;
}

async function waitForFrame(
    completed: number,
    yieldFrame: NonNullable<ReplaySchedule['yieldFrame']>,
    owner: ReplaySchedule['owner'],
) {
    if (!owner) return yieldFrame(completed);
    let detach: (() => void) | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            // 帧回调可能也由 owner 托管，关闭时回调会被移除，无法再唤醒等待方。
            detach = owner.onDispose(() => reject(new ForgeError('FORGE_SCOPE_DISPOSED', 'Replay cancelled')));
            Promise.resolve(yieldFrame(completed)).then(resolve, reject);
        });
    } finally {
        detach?.();
    }
}

async function chunks<S, A>(
    op: ReplayOperation<S, A>,
    {
        batchSize = 16,
        yieldFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
        owner,
    }: ReplaySchedule,
) {
    forgeInvariant(
        Number.isSafeInteger(batchSize) && batchSize > 0,
        'FORGE_REPLAY_BATCH',
        'Expected a positive batch size',
    );
    // 先核对整段时间线，避免后半段逆序时已执行前面的规则。
    let previous = op.start.atMs;
    for (const [index, step] of op.inputs.entries()) {
        forgeInvariant(
            Number.isSafeInteger(step.atMs) && step.atMs >= previous,
            'FORGE_TRACE_TIME',
            'Invalid absolute time at step ' + index,
            { index, atMs: step.atMs, previous },
        );
        previous = step.atMs;
    }
    let snapshot = op.start;
    for (let offset = 0; ; offset += batchSize) {
        if (offset) await waitForFrame(offset, yieldFrame, owner);
        forgeInvariant(!owner?.disposed, 'FORGE_SCOPE_DISPOSED', 'Replay cancelled');
        snapshot = run(op, offset, snapshot, op.inputs.slice(offset, offset + batchSize));
        if (offset + batchSize >= op.inputs.length) return snapshot;
    }
}

/** 分批录制，保留绝对步骤编号、种子、检查点和同步版的校验值。 */
export async function recordReplayAsync<S, A>(
    initial: TraceSnapshot<S>,
    steps: readonly TraceStep<A>[],
    reduce: ReplayReducer<S, A>,
    options: ReplaySchedule & { readonly interval?: number } = {},
): Promise<Replay<S, A>> {
    const op = prepareRecord(initial, steps, reduce, options.interval);
    await chunks(op, options);
    return op.finish();
}
/** 分批执行完整校验。校验期间不得改写原始记录。 */
export async function verifyReplayAsync<S, A>(
    tape: Replay<S, A>,
    reduce: ReplayReducer<S, A>,
    schedule: ReplaySchedule = {},
): Promise<TraceSnapshot<S>> {
    return chunks(preparePlay(tape, reduce), schedule);
}
