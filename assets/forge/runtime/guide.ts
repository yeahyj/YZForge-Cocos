import type { ClockDriver, PersistKey, PersistStoreContract, ScopeContract } from '../contracts';
import { foregroundDeadline } from '../core/clock';
import { ForgeError, forgeInvariant } from '../core/errors';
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
} from './guide-focus';
export { type GuideFocusStepOptions, CutoutFocusController } from './guide-cutout';

/* ============================================================================
 * 4. GuideRunner — Versioned Checkpoint State Machine (Purified for Forge Next)
 * ========================================================================== */

export interface GuideCheckpoint {
    readonly version: number;
    readonly status: 'running' | 'completed' | 'skipped';
    readonly nextStep?: string;
}

export interface GuideProgressStorage {
    read(guideId: string): GuideCheckpoint | undefined;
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

/**
 * Adapts `@forge/core` `PersistStoreContract` into a durable `GuideProgressStorage`.
 */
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

export interface GuideStepContext {
    readonly stepId: string;
    readonly scope: ScopeContract;
}

export interface GuideStep {
    readonly id: string;
    readonly timeoutMs?: number;
    run(context: GuideStepContext): void | Promise<void>;
}

export interface GuideDefinition {
    readonly id: string;
    readonly version: number;
    readonly steps: readonly GuideStep[];
    readonly allowSkip?: boolean;
}

export interface GuideResult {
    readonly status: 'completed' | 'skipped' | 'cancelled';
}

export interface GuideRunHandle {
    readonly result: Promise<GuideResult>;
    cancel(): void;
    skip(): void;
    inspect(): { readonly id: string; readonly step?: string; readonly state: 'running' | 'draining' | 'ended' };
}

export interface GuideRunnerOptions {
    readonly clock: ClockDriver;
    readonly progress?: GuideProgressStorage;
}

export class GuideRunner {
    private active: GuideRunHandle | undefined;

    constructor(private readonly opts: GuideRunnerOptions) {}

    get isBusy(): boolean {
        return this.active !== undefined;
    }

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

        const steps = definition.steps.map((s) => ({ ...s }));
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
        let stepInterrupted = false;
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
                    let timedOut = false;

                    const cancelDeadline = foregroundDeadline(
                        this.opts.clock,
                        step.timeoutMs ?? 30000,
                        () => {
                            timedOut = true;
                            stepInterrupted = true;
                            if (!stepScope.disposed) {
                                stepScope.dispose();
                            }
                        },
                        stepScope,
                    );

                    const interrupted = new Promise<void>((resolve) => stepScope.onDispose(resolve));
                    try {
                        if (!stepScope.disposed)
                            await Promise.race([interrupted, step.run({ stepId: step.id, scope: stepScope })]);
                        if (timedOut && !guideScope.disposed) {
                            throw new ForgeError('FORGE_GUIDE_TIMEOUT', `Guide step timed out: ${step.id}`);
                        }
                        if (guideScope.disposed) {
                            break;
                        }
                    } catch (err) {
                        if (timedOut && !guideScope.disposed) {
                            throw new ForgeError('FORGE_GUIDE_TIMEOUT', `Guide step timed out: ${step.id}`);
                        }
                        if (guideScope.disposed && err instanceof ForgeError && err.code === 'FORGE_SCOPE_DISPOSED') {
                            break;
                        }
                        throw err;
                    } finally {
                        cancelDeadline();
                        state = 'draining';
                        if (!stepScope.disposed) {
                            stepScope.dispose();
                        }
                        if (!timedOut && !guideScope.disposed) await stepScope.whenSettled();
                    }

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
                    if (!stopMode && !owner.disposed && !stepInterrupted) await guideScope.whenSettled();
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
