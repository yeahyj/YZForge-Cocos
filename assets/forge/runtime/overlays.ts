import type { Disposable, QualityTier, ScopeContract, FixedStepClockContract } from '../contracts';
import { forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';
import type { NodeHostAdapter, RuntimeNode } from './node-host';
import type { Point2D } from './fly-reward-layer';
export { type ToastShowOptions, type ToastQueueOptions, ToastQueue } from './toast-queue';
export { type Point2D, type FlyRewardRequest, type FlyRewardLayerOptions, FlyRewardLayer } from './fly-reward-layer';

/* ============================================================================
 * 3. FeedbackController — Hit-Flash / Screen-Shake / Hitstop Coordinator
 * ========================================================================== */

export interface FlashAdapter<TNode extends RuntimeNode> {
    setFlashIntensity(node: TNode, intensity: number): void;
    getFlashIntensity?(node: TNode): number;
}

export interface ScreenShakeRequest {
    readonly amplitude: number;
    readonly durationMs: number;
    readonly frequencyHz?: number;
    readonly owner?: ScopeContract;
}

export interface HitFlashRequest<TNode extends RuntimeNode> {
    readonly target: TNode;
    readonly durationMs?: number;
    readonly intensity?: number;
    readonly owner?: ScopeContract;
}

export interface CombatHitFeedbackRequest<TNode extends RuntimeNode> {
    readonly target?: TNode;
    readonly flashDurationMs?: number;
    readonly shakeAmplitude?: number;
    readonly shakeDurationMs?: number;
    readonly hitstopMs?: number;
    readonly owner?: ScopeContract;
}

export interface FeedbackControllerOptions<TNode extends RuntimeNode> {
    readonly host: Pick<
        NodeHostAdapter<TNode>,
        'getOpacity' | 'setOpacity' | 'getPosition' | 'setPosition' | 'isDestroyed'
    >;
    readonly cameraOrStageRoot?: TNode;
    readonly simClock?: FixedStepClockContract;
    readonly flashAdapter?: FlashAdapter<TNode>;
    readonly minHitstopIntervalMs?: number;
    readonly getShakeScale?: () => number;
}

interface ActiveFlashState<TNode extends RuntimeNode> {
    readonly node: TNode;
    readonly baselineIntensity: number;
    peakIntensity: number;
    remainingMs: number;
    totalMs: number;
    detachOwner: () => void;
}

interface ActiveShakeLayer {
    readonly amplitude: number;
    readonly durationMs: number;
    readonly frequencyHz: number;
    elapsedMs: number;
    cancelled: boolean;
    detachOwner: () => void;
}

export class FeedbackController<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private readonly rootScope = new Scope('feedback-controller');
    private readonly flashes = new Map<TNode, ActiveFlashState<TNode>>();
    private readonly shakes: ActiveShakeLayer[] = [];
    private stageBaseline: Point2D | null = null;
    private reduceMotion = false;
    private qualityTier: QualityTier = 'high';
    private elapsedTotalMs = 0;
    private lastHitstopAtMs = -Infinity;
    private readonly minHitstopIntervalMs: number;
    private readonly flashAdapter: FlashAdapter<TNode>;
    private disposed = false;

    constructor(private readonly opts: FeedbackControllerOptions<TNode>) {
        this.minHitstopIntervalMs = Math.max(0, opts.minHitstopIntervalMs ?? 90);
        this.flashAdapter = opts.flashAdapter ?? {
            getFlashIntensity: (node) => opts.host.getOpacity(node) / 255,
            setFlashIntensity: (node, level) => opts.host.setOpacity(node, Math.round(255 * level)),
        };
    }

    setReduceMotion(enabled: boolean): void {
        this.reduceMotion = enabled;
        if (enabled) {
            this.clearShakes();
        }
    }

    setQualityTier(tier: QualityTier): void {
        this.qualityTier = tier;
    }

    private effectiveShakeScale(): number {
        if (this.reduceMotion) return 0;
        if (this.opts.getShakeScale) return Math.max(0, this.opts.getShakeScale());
        if (this.qualityTier === 'low') return 0.4;
        if (this.qualityTier === 'medium') return 0.75;
        return 1;
    }

    flashHit(request: HitFlashRequest<TNode>): void {
        if (this.disposed || request.owner?.disposed || this.opts.host.isDestroyed(request.target)) return;
        const durationMs = Math.max(16, request.durationMs ?? 90);
        const intensity = Math.max(0, Math.min(1, request.intensity ?? 1));

        const existing = this.flashes.get(request.target);
        if (existing) {
            existing.detachOwner();
            existing.peakIntensity = Math.max(existing.peakIntensity, intensity);
            existing.remainingMs = Math.max(existing.remainingMs, durationMs);
            existing.totalMs = Math.max(existing.totalMs, durationMs);
            existing.detachOwner = request.owner
                ? request.owner.onDispose(() => this.restoreFlash(request.target))
                : () => {};
            this.applyFlash(existing, existing.peakIntensity);
            return;
        }

        const baseline = this.flashAdapter.getFlashIntensity?.(request.target) ?? 0;
        const detachOwner = request.owner ? request.owner.onDispose(() => this.restoreFlash(request.target)) : () => {};

        this.flashes.set(request.target, {
            node: request.target,
            baselineIntensity: baseline,
            peakIntensity: intensity,
            remainingMs: durationMs,
            totalMs: durationMs,
            detachOwner,
        });
        this.applyFlash(this.flashes.get(request.target)!, intensity);
    }

    private applyFlash(state: ActiveFlashState<TNode>, intensity: number): void {
        const level = this.opts.flashAdapter ? intensity : state.baselineIntensity * (1 - 0.25 * intensity);
        this.flashAdapter.setFlashIntensity(state.node, level);
    }

    private restoreFlash(node: TNode): void {
        const state = this.flashes.get(node);
        if (!state) return;
        this.flashes.delete(node);
        state.detachOwner();
        if (!this.opts.host.isDestroyed(node)) {
            this.flashAdapter.setFlashIntensity(node, state.baselineIntensity);
        }
    }

    shakeScreen(request: ScreenShakeRequest): void {
        if (this.disposed || request.owner?.disposed || !this.opts.cameraOrStageRoot) return;
        const scale = this.effectiveShakeScale();
        if (scale <= 0 || request.amplitude <= 0 || request.durationMs <= 0) return;

        if (!this.stageBaseline) {
            const pos = this.opts.host.getPosition(this.opts.cameraOrStageRoot);
            this.stageBaseline = { x: pos.x, y: pos.y };
        }

        const layer: ActiveShakeLayer = {
            amplitude: request.amplitude * scale,
            durationMs: request.durationMs,
            frequencyHz: request.frequencyHz ?? 28,
            elapsedMs: 0,
            cancelled: false,
            detachOwner: () => {},
        };
        if (request.owner) {
            layer.detachOwner = request.owner.onDispose(() => {
                layer.cancelled = true;
                this.reconcileShakeNow();
            });
        }
        this.shakes.push(layer);
        this.reconcileShakeNow();
    }

    triggerHitstop(durationMs: number): boolean {
        if (this.disposed || !this.opts.simClock || durationMs <= 0) return false;
        forgeInvariant(
            Number.isFinite(durationMs),
            'FORGE_FEEDBACK_HITSTOP_INVALID',
            'Hitstop duration must be finite',
        );
        if (this.elapsedTotalMs - this.lastHitstopAtMs < this.minHitstopIntervalMs) {
            return false;
        }
        this.lastHitstopAtMs = this.elapsedTotalMs;
        this.opts.simClock.hitstop(durationMs);
        return true;
    }

    triggerCombatHit(request: CombatHitFeedbackRequest<TNode>): void {
        if (this.disposed || request.owner?.disposed) return;
        if (request.target) {
            this.flashHit({
                target: request.target,
                durationMs: request.flashDurationMs ?? 85,
                intensity: 1,
                owner: request.owner,
            });
        }
        if ((request.shakeAmplitude ?? 0) > 0) {
            this.shakeScreen({
                amplitude: request.shakeAmplitude!,
                durationMs: request.shakeDurationMs ?? 140,
                owner: request.owner,
            });
        }
        if ((request.hitstopMs ?? 0) > 0) {
            this.triggerHitstop(request.hitstopMs!);
        }
    }

    step(realDeltaMs: number): void {
        if (this.disposed || realDeltaMs < 0) return;
        this.elapsedTotalMs += realDeltaMs;

        // 1. Advance hit flashes
        for (const [node, state] of Array.from(this.flashes.entries())) {
            if (this.opts.host.isDestroyed(node)) {
                this.flashes.delete(node);
                state.detachOwner();
                continue;
            }
            state.remainingMs -= realDeltaMs;
            if (state.remainingMs <= 0) {
                this.restoreFlash(node);
            } else {
                const ratio = state.remainingMs / state.totalMs;
                this.applyFlash(state, state.peakIntensity * ratio);
            }
        }

        // 2. Advance screen shakes
        if (this.shakes.length > 0) {
            for (let i = 0; i < this.shakes.length; i++) {
                this.shakes[i].elapsedMs += realDeltaMs;
            }
            this.reconcileShakeNow();
        }
    }

    private reconcileShakeNow(): void {
        const stage = this.opts.cameraOrStageRoot;
        if (!stage || this.opts.host.isDestroyed(stage)) {
            this.shakes.length = 0;
            this.stageBaseline = null;
            return;
        }

        let offsetX = 0;
        let offsetY = 0;
        let writeIdx = 0;

        for (let i = 0; i < this.shakes.length; i++) {
            const s = this.shakes[i];
            if (s.cancelled || s.elapsedMs >= s.durationMs) {
                s.detachOwner();
                continue;
            }
            const decay = 1 - s.elapsedMs / s.durationMs;
            const envelope = decay * decay;
            const phase = (s.elapsedMs / 1000) * s.frequencyHz * Math.PI * 2;
            offsetX += Math.sin(phase) * s.amplitude * envelope;
            offsetY += Math.cos(phase * 1.31 + 0.7) * s.amplitude * envelope;
            this.shakes[writeIdx++] = s;
        }
        this.shakes.length = writeIdx;

        if (!this.stageBaseline) return;
        if (this.shakes.length === 0) {
            this.opts.host.setPosition(stage, this.stageBaseline.x, this.stageBaseline.y);
            this.stageBaseline = null;
        } else {
            this.opts.host.setPosition(stage, this.stageBaseline.x + offsetX, this.stageBaseline.y + offsetY);
        }
    }

    clearShakes(): void {
        for (let i = 0; i < this.shakes.length; i++) {
            this.shakes[i].detachOwner();
        }
        this.shakes.length = 0;
        if (
            this.stageBaseline &&
            this.opts.cameraOrStageRoot &&
            !this.opts.host.isDestroyed(this.opts.cameraOrStageRoot)
        ) {
            this.opts.host.setPosition(this.opts.cameraOrStageRoot, this.stageBaseline.x, this.stageBaseline.y);
        }
        this.stageBaseline = null;
    }

    inspect(): { readonly activeFlashCount: number; readonly activeShakeCount: number } {
        return Object.freeze({
            activeFlashCount: this.flashes.size,
            activeShakeCount: this.shakes.length,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const node of Array.from(this.flashes.keys())) {
            this.restoreFlash(node);
        }
        this.clearShakes();
        this.rootScope.dispose();
    }
}
