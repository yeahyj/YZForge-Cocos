import { assertSyncFunction, assertSyncValue, ForgeError, forgeInvariant } from '../../core/errors.ts';
import { SeededRandom } from '../random/index.ts';

function describeFailure(cause: unknown): string {
    try {
        return String(cause instanceof Error ? cause.message : cause);
    } catch {
        // 宿主可抛出没有原型或拒绝字符串转换的对象，仍保留原值供调试。
        return 'unprintable thrown value';
    }
}

/** 一条带绝对逻辑时间的输入。同一毫秒的动作按数组顺序处理。 */
export interface TraceStep<Action> {
    readonly atMs: number;
    readonly action: Action;
}

/** 起点或步骤结束后的断点。seed 是下一次抽样所需的完整随机状态。 */
export interface TraceSnapshot<State> {
    readonly atMs: number;
    readonly seed: number;
    readonly state: State;
}

/** 传给同步逻辑的时间和局内随机源。index 从本次回放的 0 开始计数。 */
export interface TraceFrame {
    readonly index: number;
    readonly atMs: number;
    readonly deltaMs: number;
    readonly random: SeededRandom;
}

/**
 * 从给定断点按顺序回放一段输入，返回可继续回放的最终断点。
 * reduce 应返回新状态。可在 assertStep 逐步检查或记录快照，框架不复制或积累历史状态。
 */
export function replayTrace<State, Action>(
    initial: TraceSnapshot<State>,
    steps: readonly TraceStep<Action>[],
    reduce: (state: Readonly<State>, action: Action, frame: TraceFrame) => State,
    assertStep?: (snapshot: TraceSnapshot<State>, index: number, action: Action) => void,
): TraceSnapshot<State> {
    const random = new SeededRandom(initial.seed);
    let previous = initial.atMs;
    forgeInvariant(
        Number.isSafeInteger(previous) && previous >= 0,
        'FORGE_TRACE_TIME',
        'Expected a nonnegative starting time in whole milliseconds',
    );
    // 在第一次执行逻辑前拒绝整段倒序输入，避免回放一半才发现录制数据有误。
    for (let index = 0; index < steps.length; index++) {
        const { atMs } = steps[index];
        if (!Number.isSafeInteger(atMs) || atMs < previous) {
            throw new ForgeError('FORGE_TRACE_TIME', 'Invalid absolute time at step ' + index, {
                index,
                atMs,
                previous,
            });
        }
        previous = atMs;
    }
    assertSyncFunction(reduce, 'replayTrace.reduce');
    if (assertStep) assertSyncFunction(assertStep, 'replayTrace.assertStep');
    let { state, atMs } = initial;
    for (let index = 0; index < steps.length; index++) {
        const step = steps[index];
        const deltaMs = step.atMs - atMs;
        atMs = step.atMs;
        const seed = random.state;
        let phase = 'reduce';
        try {
            state = assertSyncValue(reduce(state, step.action, { index, atMs, deltaMs, random }), 'replayTrace.reduce');
            if (assertStep) {
                phase = 'assertStep';
                const snapshot = { state, atMs, seed: random.state };
                assertSyncValue(assertStep(snapshot, index, step.action), 'replayTrace.assertStep');
            }
        } catch (cause) {
            throw new ForgeError(
                'FORGE_TRACE_STEP',
                phase + ' failed at step ' + index + ' (' + atMs + ' ms) — ' + describeFailure(cause),
                { index, atMs, seed, action: step.action, phase, cause },
            );
        }
    }
    return { state, atMs, seed: random.state };
}
