import type { Disposable, QualityTier, ScopeContract, FixedStepClockContract } from '../contracts';
import { forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';
import type { NodeHostAdapter, RuntimeNode } from './node-host';
import type { Point2D } from './fly-reward-layer';
export { type ToastShowOptions, type ToastQueueOptions, ToastQueue } from './toast-queue';
export { type Point2D, type FlyRewardRequest, type FlyRewardLayerOptions, FlyRewardLayer } from './fly-reward-layer';

// 命中反馈的闪烁、震动和停顿。

/** 将受击闪烁强度映射到目标材质或其他渲染属性。 */
export interface FlashAdapter<TNode extends RuntimeNode> {
    /** 给指定节点写入闪烁强度。 */
    setFlashIntensity(node: TNode, intensity: number): void;
    /** 读取原始强度，便于效果结束后还原。 */
    getFlashIntensity?(node: TNode): number;
}

/** 控制一次镜头或舞台震动。 */
export interface ScreenShakeRequest {
    /** 偏移振幅，使用舞台坐标单位。 */
    readonly amplitude: number;
    /** 震动持续的毫秒数。 */
    readonly durationMs: number;
    /** 每秒振动的频率，单位 Hz。 */
    readonly frequencyHz?: number;
    /** 提前终止此次震动的作用域。 */
    readonly owner?: ScopeContract;
}

/** 描述一个节点的受击闪烁。 */
export interface HitFlashRequest<TNode extends RuntimeNode> {
    /** 显示闪烁的目标节点。 */
    readonly target: TNode;
    /** 闪烁持续的毫秒数。 */
    readonly durationMs?: number;
    /** 闪烁的峰值强度。 */
    readonly intensity?: number;
    /** 负责清理本次闪烁的作用域。 */
    readonly owner?: ScopeContract;
}

/** 在一次已确认命中后组合闪烁、震动及逻辑停顿。 */
export interface CombatHitFeedbackRequest<TNode extends RuntimeNode> {
    /** 需要闪烁的节点。 */
    readonly target?: TNode;
    /** 目标闪烁持续的毫秒数。 */
    readonly flashDurationMs?: number;
    /** 镜头震动振幅。 */
    readonly shakeAmplitude?: number;
    /** 震动持续的毫秒数。 */
    readonly shakeDurationMs?: number;
    /** 固定步时钟的命中停顿时长，毫秒。 */
    readonly hitstopMs?: number;
    /** 本次反馈的生命周期。 */
    readonly owner?: ScopeContract;
}

/** 指定战斗反馈所需的节点操作、时钟及强度策略。 */
export interface FeedbackControllerOptions<TNode extends RuntimeNode> {
    /** 读写节点透明度和位置的宿主。 */
    readonly host: Pick<
        NodeHostAdapter<TNode>,
        'getOpacity' | 'setOpacity' | 'getPosition' | 'setPosition' | 'isDestroyed'
    >;
    /** 实际承受镜头震动偏移的节点。 */
    readonly cameraOrStageRoot?: TNode;
    /** 接受命中停顿的逻辑时钟。 */
    readonly simClock?: FixedStepClockContract;
    /** 设置自定义材质闪烁强度的适配器。 */
    readonly flashAdapter?: FlashAdapter<TNode>;
    /** 两次停顿的最短间隔，单位毫秒。 */
    readonly minHitstopIntervalMs?: number;
    /** 按当前画质或玩家设置提供震动强度系数。 */
    readonly getShakeScale?: () => number;
}

/** 记录一个正在闪烁的目标及效果结束时的还原信息。 */
interface ActiveFlashState<TNode extends RuntimeNode> {
    /** 正在应用闪烁的节点。 */
    readonly node: TNode;
    /** 效果开始前的原始强度。 */
    readonly baselineIntensity: number;
    /** 本次效果的峰值强度。 */
    peakIntensity: number;
    /** 剩余的表现时间，毫秒。 */
    remainingMs: number;
    /** 总持续时间，毫秒。 */
    totalMs: number;
    /** 提前结束时解除作用域关联。 */
    detachOwner: () => void;
}

/** 记录一次可与其他震动叠加的镜头偏移。 */
interface ActiveShakeLayer {
    /** 此层的震动幅度。 */
    readonly amplitude: number;
    /** 此层持续的毫秒数。 */
    readonly durationMs: number;
    /** 此层振动的频率，单位 Hz。 */
    readonly frequencyHz: number;
    /** 此层已推进的毫秒数。 */
    elapsedMs: number;
    /** 是否已被使用方取消。 */
    cancelled: boolean;
    /** 结束时解除作用域关联。 */
    detachOwner: () => void;
}

/** 统一播放命中闪烁、镜头震动和可选的命中停顿。每帧以真实毫秒推进表现。 */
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

    /** 指定宿主、受震节点及需要联动的逻辑时钟。 */
    constructor(private readonly opts: FeedbackControllerOptions<TNode>) {
        this.minHitstopIntervalMs = Math.max(0, opts.minHitstopIntervalMs ?? 90);
        this.flashAdapter = opts.flashAdapter ?? {
            getFlashIntensity: (node) => opts.host.getOpacity(node) / 255,
            setFlashIntensity: (node, level) => opts.host.setOpacity(node, Math.round(255 * level)),
        };
    }

    /** 启用减少动态效果设置，清理已有震动。 */
    setReduceMotion(enabled: boolean): void {
        this.reduceMotion = enabled;
        if (enabled) {
            this.clearShakes();
        }
    }

    /** 切换反馈使用的画质档位。 */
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

    /** 让指定节点播放一次受击闪烁。 */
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

    /** 向镜头或舞台添加一次限时震动。 */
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

    /** 尝试触发指定毫秒的命中停顿，返回是否生效。 */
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

    /** 根据一次已发生的命中触发配置中的反馈。 */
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

    /** 用实际经过的毫秒推进闪烁和震动。 */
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

    /** 停止全部震动并还原偏移。 */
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

    /** 查看活跃的闪烁和震动数量。 */
    inspect(): { readonly activeFlashCount: number; readonly activeShakeCount: number } {
        return Object.freeze({
            activeFlashCount: this.flashes.size,
            activeShakeCount: this.shakes.length,
        });
    }

    /** 结束所有反馈并清理资源。 */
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
