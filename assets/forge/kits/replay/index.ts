import { assertSyncFunction, assertSyncValue, ForgeError, forgeInvariant } from '../../core/errors.ts';
import { computeChecksum } from '../../core/storage-envelope.ts';
import { replayTrace, type TraceFrame, type TraceSnapshot, type TraceStep } from '../simulation/replay.ts';

const format = 'forge-replay-v2';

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

/** 每步按相同顺序构建 JSON 值树。只跟踪当前祖先，允许共享引用但每次独立复制。 */
function canonical(value: unknown, input: boolean, ancestors: Set<object>): unknown {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) invalidData();
        forgeInvariant(input || !Object.is(value, -0), 'FORGE_REPLAY_DATA', 'Normalize negative zero in replay state');
        return value === 0 ? 0 : value;
    }
    if (typeof value !== 'object' || ancestors.has(value)) invalidData();
    ancestors.add(value);
    const read = (key: string) => {
        // 只接受 JSON 能保留的自有数据属性。拒绝访问器，避免读取过程本身改变结果。
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field?.enumerable || !('value' in field)) invalidData();
        return canonical(field.value, input, ancestors);
    };
    const keys = Reflect.ownKeys(value);
    let copy: object;
    if (Array.isArray(value)) {
        if (keys.length !== value.length + 1) invalidData();
        copy = Array.from({ length: value.length }, (_, i) => read(String(i)));
    } else {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) invalidData();
        if (keys.some((key) => typeof key !== 'string')) invalidData();
        copy = Object.fromEntries((keys as string[]).sort().map((key) => [key, read(key)]));
    }
    ancestors.delete(value);
    return Object.freeze(copy);
}

function capture<T>(value: T, input = false): T {
    return canonical(value, input, new Set()) as T;
}

function captureSnapshot<State>(value: TraceSnapshot<State>): TraceSnapshot<State> {
    forgeInvariant(value && typeof value === 'object', 'FORGE_REPLAY_FORMAT', 'Missing replay snapshot');
    const snapshot = capture(value);
    forgeInvariant(snapshot.state !== undefined, 'FORGE_REPLAY_FORMAT', 'Missing snapshot state');
    return snapshot;
}

function captureSteps<Action>(steps: readonly TraceStep<Action>[]): readonly TraceStep<Action>[] {
    const inputs = capture(steps, true);
    for (const step of inputs)
        forgeInvariant(step && step.action !== undefined, 'FORGE_REPLAY_FORMAT', 'Missing replay action');
    return inputs;
}

function checksum<State, Action>(snapshot: TraceSnapshot<State>, step?: TraceStep<Action>): string {
    return computeChecksum(JSON.stringify([snapshot.atMs, snapshot.seed, snapshot.state, step ?? null]));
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

/** 记录、完整验证和跳转共用一步执行逻辑。快照间隔只影响存储与跳转成本。 */
function run<State, Action>(
    initial: TraceSnapshot<State>,
    steps: readonly TraceStep<Action>[],
    reduce: ReplayReducer<State, Action>,
    offset: number,
    visit: (snapshot: TraceSnapshot<State>, index: number) => void,
): TraceSnapshot<State> {
    assertSyncFunction(reduce, 'Replay reducer');
    try {
        return replayTrace(
            initial,
            steps,
            (state, action, frame) => {
                const absolute = offset ? { ...frame, index: offset + frame.index } : frame;
                return capture(assertSyncValue(reduce(state, action, absolute), 'Replay reducer'));
            },
            visit,
        );
    } catch (error) {
        traceFailure(error, offset);
    }
}

/** 从初始快照执行输入轨迹，保存校验值和周期快照。输入可以直接使用 InputRouter.record 的 steps。 */
export function recordReplay<State, Action>(
    initial: TraceSnapshot<State>,
    steps: readonly TraceStep<Action>[],
    reduce: ReplayReducer<State, Action>,
    interval = 60,
): Replay<State, Action> {
    forgeInvariant(
        Number.isSafeInteger(interval) && interval > 0,
        'FORGE_REPLAY_INTERVAL',
        'Expected a positive snapshot interval',
    );
    const start = captureSnapshot(initial);
    const inputs = captureSteps(steps);
    const checksums = [checksum(start)];
    const snapshots = [start];
    run(start, inputs, reduce, 0, (snapshot, index) => {
        checksums.push(checksum(snapshot, inputs[index]));
        if ((index + 1) % interval === 0) snapshots.push(Object.freeze(snapshot));
    });
    return Object.freeze({
        format,
        interval,
        steps: inputs,
        snapshots: Object.freeze(snapshots),
        checksums: Object.freeze(checksums),
    });
}

function check<State, Action>(
    tape: Replay<State, Action>,
    count: number,
    snapshot: TraceSnapshot<State>,
    step?: TraceStep<Action>,
): void {
    const actual = checksum(snapshot, step);
    const expected = tape.checksums[count];
    if (actual !== expected)
        throw new ForgeError('FORGE_REPLAY_DIVERGED', 'Replay diverged after ' + count + ' actions', {
            index: count - 1,
            atMs: snapshot.atMs,
            expected,
            actual,
        });
}

function play<State, Action>(
    tape: Replay<State, Action>,
    reduce: ReplayReducer<State, Action>,
    seek?: number,
): TraceSnapshot<State> {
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
    const initial = captureSnapshot<State>(tape.snapshots[slot]);
    check(tape, offset, initial, offset ? capture(tape.steps[offset - 1], true) : undefined);
    const steps = captureSteps<Action>(seek === undefined ? tape.steps : tape.steps.slice(offset, count));
    return run(initial, steps, reduce, offset, (snapshot, index) => {
        const completed = offset + index + 1;
        check(tape, completed, snapshot, steps[index]);
        if (completed % tape.interval === 0)
            check(tape, completed, captureSnapshot(tape.snapshots[completed / tape.interval]), steps[index]);
    });
}

/** 从头重新计算并检查每一步及全部已存快照。即使之后结果重新一致也会报告最早分歧。 */
export function verifyReplay<State, Action>(
    tape: Replay<State, Action>,
    reduce: ReplayReducer<State, Action>,
): TraceSnapshot<State> {
    return play(tape, reduce);
}

/** 从最近快照快进到已执行 count 个动作的位置。跳过的历史由调用方预先用 verifyReplay 核对。 */
export function seekReplay<State, Action>(
    tape: Replay<State, Action>,
    count: number,
    reduce: ReplayReducer<State, Action>,
): TraceSnapshot<State> {
    return play(tape, reduce, count);
}
