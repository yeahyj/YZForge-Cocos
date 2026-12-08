import type { Disposable, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';
import type { NodeHostAdapter, RuntimeNode } from './node-host';
import {
    computeFocusGeometry,
    type FocusFrame,
    type FocusGeometry,
    type FocusRect,
    type FocusShape,
    type GuideTargetLease,
    interpolateFocusFrame,
    intersectFocusRect,
    isPointInsideFocus,
} from './guide-focus';

/* ============================================================================
 * 3. Engine-Agnostic CutoutFocusController (Testable in Node & Cocos)
 * ========================================================================== */

export interface GuideFocusStepOptions {
    readonly message: string;
    readonly durationMs?: number;
    readonly shape?: FocusShape;
    readonly padding?: number;
    readonly radius?: number;
}

export class CutoutFocusController<TNode extends RuntimeNode = RuntimeNode> implements Disposable {
    private currentFrame: FocusFrame | null = null;
    private activeWait: {
        readonly target: GuideTargetLease<TNode>;
        readonly from: FocusFrame;
        readonly goal: FocusGeometry;
        readonly durationMs: number;
        elapsedMs: number;
        focused: boolean;
        readonly finish: (error?: unknown) => void;
    } | null = null;
    private viewportBounds: FocusRect;
    private visible = false;
    private message = '';
    private disposed = false;

    constructor(
        private readonly host: Pick<
            NodeHostAdapter<TNode>,
            'getPosition' | 'getSize' | 'getAnchor' | 'getActive' | 'isDestroyed' | 'onClick'
        >,
        viewport: FocusRect = { left: -375, bottom: -667, right: 375, top: 667 },
    ) {
        this.viewportBounds = viewport;
    }

    setViewport(viewport: FocusRect): void {
        this.viewportBounds = viewport;
    }

    get isVisible(): boolean {
        return this.visible;
    }

    get currentMessage(): string {
        return this.message;
    }

    get frame(): FocusFrame | null {
        return this.currentFrame;
    }

    private computeNodeRect(node: TNode): FocusRect {
        const pos = this.host.getPosition(node);
        const size = this.host.getSize(node);
        const anchor = this.host.getAnchor(node);
        const left = pos.x - anchor.x * size.width;
        const bottom = pos.y - anchor.y * size.height;
        return {
            left,
            bottom,
            right: left + size.width,
            top: bottom + size.height,
        };
    }

    /**
     * Returns `true` when the shield SHOULD BLOCK the pointer event at `(localX, localY)`.
     * Only passes through when `focused === true`, `target.isCurrent()`, AND `(localX, localY)` is inside BOTH
     * the geometric cutout (`isPointInsideFocus`) AND the target node's own bounds!
     */
    shouldBlockInputAt(localX: number, localY: number): boolean {
        if (!this.visible) return false;
        const wait = this.activeWait;
        if (!wait || !wait.focused || !this.currentFrame || !wait.target.isCurrent()) {
            return true;
        }
        if (!isPointInsideFocus(this.currentFrame.hole, localX, localY)) {
            return true;
        }
        const targetRect = this.computeNodeRect(wait.target.value);
        const inNode =
            localX >= targetRect.left &&
            localX <= targetRect.right &&
            localY >= targetRect.bottom &&
            localY <= targetRect.top;
        return !inNode;
    }

    waitForClick(
        target: GuideTargetLease<TNode>,
        options: GuideFocusStepOptions,
        stepScope: ScopeContract,
    ): Promise<void> {
        forgeInvariant(!this.disposed, 'FORGE_GUIDE_DISPOSED', 'CutoutFocusController is disposed');
        forgeInvariant(!this.activeWait, 'FORGE_GUIDE_FOCUS_BUSY', 'Another guide focus step is already waiting');
        forgeInvariant(!stepScope.disposed, 'FORGE_SCOPE_DISPOSED', 'Step Scope is already disposed');
        forgeInvariant(
            target.isCurrent() && !this.host.isDestroyed(target.value) && this.host.getActive(target.value),
            'FORGE_GUIDE_TARGET_INVALID',
            `Guide target "${target.key}" is invalid or inactive`,
        );

        const visibleRect = intersectFocusRect(this.viewportBounds, this.computeNodeRect(target.value));
        forgeInvariant(
            visibleRect !== undefined,
            'FORGE_GUIDE_TARGET_OUT_OF_VIEW',
            `Guide target "${target.key}" is outside visible viewport; scroll it into view first`,
        );

        const durationMs = Math.max(0, options.durationMs ?? 350);
        const goal = computeFocusGeometry(
            visibleRect,
            options.shape ?? 'rounded-rect',
            options.padding ?? 8,
            options.radius ?? 12,
        );
        const startFrame: FocusFrame = this.currentFrame ?? {
            hole: { rect: this.viewportBounds, radius: 0 },
            shade: 0,
        };

        this.visible = true;
        this.message = options.message;
        this.currentFrame = durationMs === 0 ? interpolateFocusFrame(startFrame, goal, 1) : startFrame;

        return new Promise<void>((resolve, reject) => {
            const cleanups: Array<() => void> = [];
            const waitRecord = {
                target,
                from: startFrame,
                goal,
                durationMs,
                elapsedMs: 0,
                focused: durationMs === 0,
                finish: (err?: unknown) => {
                    if (this.activeWait !== waitRecord) return;
                    this.activeWait = null;
                    for (let i = 0; i < cleanups.length; i++) {
                        cleanups[i]();
                    }
                    if (err !== undefined) {
                        reject(err);
                    } else {
                        resolve();
                    }
                },
            };
            this.activeWait = waitRecord;

            cleanups.push(
                this.host.onClick(target.value, () => {
                    if (waitRecord.focused && target.isCurrent()) {
                        waitRecord.finish();
                    }
                }),
            );
            cleanups.push(
                stepScope.onDispose(() => {
                    waitRecord.finish(new ForgeError('FORGE_SCOPE_DISPOSED', 'Guide step scope disposed'));
                }),
            );
            cleanups.push(
                target.scope.onDispose(() => {
                    waitRecord.finish(new ForgeError('FORGE_GUIDE_TARGET_LOST', `Guide target lost: ${target.key}`));
                }),
            );
        });
    }

    step(dtMs: number): void {
        if (this.disposed || dtMs < 0 || !this.activeWait) return;
        const w = this.activeWait;
        if (!w.target.isCurrent() || this.host.isDestroyed(w.target.value) || !this.host.getActive(w.target.value)) {
            w.finish(new ForgeError('FORGE_GUIDE_TARGET_LOST', `Guide target lost: ${w.target.key}`));
            return;
        }
        w.elapsedMs += dtMs;
        const progress = w.durationMs > 0 ? Math.min(1, w.elapsedMs / w.durationMs) : 1;
        this.currentFrame = interpolateFocusFrame(w.from, w.goal, progress);
        w.focused = progress >= 1;
    }

    close(): void {
        if (this.activeWait) {
            this.activeWait.finish(new ForgeError('FORGE_GUIDE_FOCUS_CLOSED', 'Guide focus session closed'));
        }
        this.visible = false;
        this.message = '';
        this.currentFrame = null;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.close();
    }
}
