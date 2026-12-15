import type { ClockDriver, PersistKey, PersistStoreContract, ScopeContract } from '../contracts';
import { foregroundDeadline } from '../core/clock.ts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
export {
    type FocusRect,
    type FocusShape,
    type FocusGeometry,
    type FocusFrame,
    intersectFocusRect,
    computeFocusGeometry,
    interpolateFocusFrame,
    isPointInsideFocus,
    type GuideTargetLease,
    GuideTargetRegistry,
} from './guide-focus.ts';
export { type GuideFocusStepOptions, CutoutFocusController } from './guide-cutout.ts';

// 引导按步骤运行，使用带版本的断点恢复进度。

/** 用于重启后继续引导的轻量存档。 */
export interface GuideCheckpoint {
    /** 生成此进度的引导定义版本。 */
    readonly version: number;
    /** 目前进行中、已完成或已跳过。 */
    readonly status: 'running' | 'completed' | 'skipped';
    /** 恢复时应执行的下一步标识。 */
    readonly nextStep?: string;
}

/** 按引导标识读写断点的存储接口。 */
export interface GuideProgressStorage {
    /** 读取已有断点，首次运行时可返回 undefined。 */
    read(guideId: string): GuideCheckpoint | undefined;
    /** 保存本流程的版本、状态和下一步。 */
    write(guideId: string, checkpoint: GuideCheckpoint): void;
}

function isGuideCheckpoint(val: unknown): val is GuideCheckpoint {
    if (!val || typeof val !== 'object') return false;
    const c = val as Partial<GuideCheckpoint>;
    if (typeof c.version !== 'number' || !Number.isSafeInteger(c.version) || c.version <= 0) return false;
    if (c.status === 'completed' || c.status === 'skipped') return true;
    if (c.status === 'running') return typeof c.nextStep === 'string' && c.nextStep.length > 0;
    return false;
}

/** 用普通持久化存储创建引导进度适配器，每个引导按自己的标识保存。 */
export function createPersistGuideStorage(store: PersistStoreContract): GuideProgressStorage {
    const keyFor = (guideId: string): PersistKey<GuideCheckpoint | null> => ({
        id: `guide.progress.${encodeURIComponent(guideId)}`,
        version: 1,
        defaultValue: () => null,
        validate: (v): v is GuideCheckpoint | null => v === null || isGuideCheckpoint(v),
    });

    return {
        read(guideId: string): GuideCheckpoint | undefined {
            return store.get(keyFor(guideId)) ?? undefined;
        },
        write(guideId: string, checkpoint: GuideCheckpoint): void {
            store.set(keyFor(guideId), checkpoint);
        },
    };
}

/** 单个引导步骤执行时的上下文。 */
export interface GuideStepContext {
    /** 正在运行的步骤标识。 */
    readonly stepId: string;
    /** 本步骤的作用域，把点击等待、计时器与监听挂在这里。 */
    readonly scope: ScopeContract;
}

/** 引导中的一个具名步骤，支持同步完成或异步等待。 */
export interface GuideStep {
    /** 在该引导定义内唯一、用于恢复进度的步骤标识。 */
    readonly id: string;
    /** 允许等待此步骤的最长前台毫秒数。 */
    readonly timeoutMs?: number;
    /** 执行步骤逻辑，返回的 Promise 完成后推进下一步。 */
    run(context: GuideStepContext): void | Promise<void>;
}

/** 完整引导的版本化定义及有序步骤。 */
export interface GuideDefinition {
    /** 用于区分流程和持久化断点的标识。 */
    readonly id: string;
    /** 步骤结构版本，用于判断已有断点能否复用。 */
    readonly version: number;
    /** 实际执行顺序排列的步骤。 */
    readonly steps: readonly GuideStep[];
    /** 是否允许玩家跳过剩余步骤。 */
    readonly allowSkip?: boolean;
}

/** 引导结束后的业务状态。 */
export interface GuideResult {
    /** 区分全部完成、玩家跳过和流程被取消。 */
    readonly status: 'completed' | 'skipped' | 'cancelled';
}

/** 观察或控制一次正在进行的引导。 */
export interface GuideRunHandle {
    /** 等待本轮流程的最终结果，步骤出错时可捕获异常。 */
    readonly result: Promise<GuideResult>;
    /** 取消当前流程并结束活动步骤。 */
    cancel(): void;
    /** 在定义允许时跳过剩余步骤。 */
    skip(): void;
    /** 读取流程标识、步骤和运行、收尾或结束状态。 */
    inspect(): { readonly id: string; readonly step?: string; readonly state: 'running' | 'draining' | 'ended' };
}

/** 为引导执行器提供前台计时及可选的断点存储。 */
export interface GuideRunnerOptions {
    /** 用于步骤超时的时钟。 */
    readonly clock: ClockDriver;
    /** 可选的断点存储，支持下次启动继续。 */
    readonly progress?: GuideProgressStorage;
}

/** 按顺序执行引导步骤并维护断点，同一执行器同时只运行一个流程。 */
export class GuideRunner {
    private active: GuideRunHandle | undefined;

    /** 传入时钟与可选的进度存储。 */
    constructor(private readonly opts: GuideRunnerOptions) {}

    /** 是否有引导正在执行或等待收尾。 */
    get isBusy(): boolean {
        return this.active !== undefined;
    }

    /** 从匹配的进度开始执行并返回可取消、可等待结果的句柄，生命周期归 owner。 */
    start(definition: GuideDefinition, owner: ScopeContract): GuideRunHandle {
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot start guide on disposed owner Scope');
        forgeInvariant(!this.active, 'FORGE_GUIDE_BUSY', 'Another guide is already running or draining');
        forgeInvariant(
            definition.id.trim().length > 0 &&
                Number.isSafeInteger(definition.version) &&
                definition.version > 0 &&
                definition.steps.length > 0,
            'FORGE_GUIDE_DEFINITION_INVALID',
            'Guide requires non-empty id, positive integer version, and at least one step',
        );

        const steps = definition.steps.slice();
        const seenIds = new Set<string>();
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            forgeInvariant(
                step.id.trim().length > 0 && !seenIds.has(step.id) && typeof step.run === 'function',
                'FORGE_GUIDE_DEFINITION_INVALID',
                `Invalid or duplicate guide step id "${step.id}"`,
            );
            forgeInvariant(
                step.timeoutMs === undefined || (Number.isFinite(step.timeoutMs) && step.timeoutMs > 0),
                'FORGE_GUIDE_DEFINITION_INVALID',
                `Invalid timeoutMs on guide step "${step.id}"`,
            );
            seenIds.add(step.id);
        }

        const verifyNotNewer = (saved: GuideCheckpoint | undefined) => {
            forgeInvariant(
                !saved || saved.version <= definition.version,
                'FORGE_GUIDE_PROGRESS_NEWER',
                `Saved guide "${definition.id}" version (${saved?.version}) is newer than definition (${definition.version})`,
            );
        };

        const saved = this.opts.progress?.read(definition.id);
        verifyNotNewer(saved);
        const checkpoint = saved?.version === definition.version ? saved : undefined;
        let stepIndex = checkpoint?.status === 'running' ? steps.findIndex((s) => s.id === checkpoint.nextStep) : 0;
        forgeInvariant(
            stepIndex >= 0,
            'FORGE_GUIDE_PROGRESS_INVALID',
            `Checkpoint nextStep "${checkpoint?.nextStep}" not found in guide "${definition.id}"`,
        );

        const guideScope = owner.child(`guide:${definition.id}`);
        let timeoutError: ForgeError | undefined;
        let stopMode: 'cancelled' | 'skipped' | undefined;
        let state: 'running' | 'draining' | 'ended' = 'running';
        let currentStepId: string | undefined;

        const saveCheckpoint = (cp: GuideCheckpoint) => {
            verifyNotNewer(this.opts.progress?.read(definition.id));
            this.opts.progress?.write(definition.id, Object.freeze(cp));
        };

        const execute = async (): Promise<GuideResult> => {
            try {
                if (checkpoint && checkpoint.status !== 'running') {
                    return Object.freeze({ status: checkpoint.status });
                }

                for (; stepIndex < steps.length; stepIndex++) {
                    if (guideScope.disposed) {
                        break;
                    }
                    const step = steps[stepIndex];
                    currentStepId = step.id;
                    const stepScope = guideScope.child(`step:${step.id}`);
                    let interrupt!: () => void;
                    const interrupted = new Promise<void>((resolve) => {
                        interrupt = resolve;
                    });
                    const detach = guideScope.onDispose(interrupt);
                    // 步骤返回后可能仍有作用域托管的异步工作。整个收尾过程同样受超时与跳过控制。
                    const cancelDeadline = foregroundDeadline(
                        this.opts.clock,
                        step.timeoutMs ?? 30000,
                        () => {
                            interrupt();
                            // 同一轮时钟通知仍可能调用步骤监听，必须同步注销。
                            let details;
                            try {
                                stepScope.dispose();
                            } catch (cleanupError) {
                                details = { cleanupError };
                            }
                            timeoutError = new ForgeError(
                                'FORGE_GUIDE_TIMEOUT',
                                `Guide step timed out: ${step.id}`,
                                details,
                            );
                        },
                        guideScope,
                    );
                    try {
                        try {
                            if (!timeoutError && !stepScope.disposed)
                                await Promise.race([interrupted, step.run({ stepId: step.id, scope: stepScope })]);
                        } finally {
                            state = 'draining';
                            stepScope.dispose();
                            if (!timeoutError && !guideScope.disposed)
                                await Promise.race([interrupted, stepScope.whenSettled()]);
                        }
                    } catch (err) {
                        if (guideScope.disposed && err instanceof ForgeError && err.code === 'FORGE_SCOPE_DISPOSED')
                            break;
                        throw err;
                    } finally {
                        cancelDeadline();
                        detach();
                    }
                    if (timeoutError && !guideScope.disposed) throw timeoutError;
                    if (guideScope.disposed) {
                        break;
                    }

                    saveCheckpoint(
                        stepIndex + 1 < steps.length
                            ? { version: definition.version, status: 'running', nextStep: steps[stepIndex + 1].id }
                            : { version: definition.version, status: 'completed' },
                    );
                    state = 'running';
                }

                if (guideScope.disposed) {
                    if (stopMode === 'skipped') {
                        saveCheckpoint({ version: definition.version, status: 'skipped' });
                        return Object.freeze({ status: 'skipped' });
                    }
                    return Object.freeze({ status: 'cancelled' });
                }

                return Object.freeze({ status: 'completed' });
            } finally {
                state = 'draining';
                try {
                    if (!guideScope.disposed) {
                        guideScope.dispose();
                    }
                    if (!stopMode && !owner.disposed && !timeoutError) await guideScope.whenSettled();
                } finally {
                    state = 'ended';
                    if (this.active === handle) {
                        this.active = undefined;
                    }
                }
            }
        };

        const result = Promise.resolve().then(execute);
        const handle: GuideRunHandle = Object.freeze({
            result,
            cancel: () => {
                if (state === 'ended' || guideScope.disposed) return;
                stopMode = 'cancelled';
                state = 'draining';
                guideScope.dispose();
            },
            skip: () => {
                forgeInvariant(
                    Boolean(definition.allowSkip),
                    'FORGE_GUIDE_SKIP_DISABLED',
                    'This guide cannot be skipped',
                );
                if (state === 'ended' || guideScope.disposed) return;
                stopMode = 'skipped';
                state = 'draining';
                guideScope.dispose();
            },
            inspect: () => Object.freeze({ id: definition.id, step: currentStepId, state }),
        });

        this.active = handle;
        return handle;
    }
}
