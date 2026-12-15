import type { Disposable, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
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
} from './guide-focus.ts';

// 高亮控制器负责动画和输入命中，可脱离 Creator 测试。

/** 单步引导的文字、高亮过渡时长及形状。 */
export interface GuideFocusStepOptions {
    /** 显示给玩家的步骤提示。 */
    readonly message: string;
    /** 高亮孔移动到新目标的动画时长，毫秒。 */
    readonly durationMs?: number;
    /** 需要绘制和命中测试的孔形状。 */
    readonly shape?: FocusShape;
    /** 高亮孔在目标四周额外留出的边距。 */
    readonly padding?: number;
    /** 圆角矩形使用的圆角半径。 */
    readonly radius?: number;
}

/** 管理引导高亮、输入放行和点击等待，适合自定义遮罩宿主。 */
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

    /** 传入支持节点位置、尺寸、锚点、显隐及点击的宿主，可另给本地视口矩形。 */
    constructor(
        private readonly host: Pick<
            NodeHostAdapter<TNode>,
            'getPosition' | 'getSize' | 'getAnchor' | 'getActive' | 'isDestroyed' | 'onClick'
        >,
        viewport: FocusRect = { left: -375, bottom: -667, right: 375, top: 667 },
    ) {
        this.viewportBounds = viewport;
    }

    /** 用本地矩形更新显示区域。 */
    setViewport(viewport: FocusRect): void {
        this.viewportBounds = viewport;
    }

    /** 遮罩当前是否可见。 */
    get isVisible(): boolean {
        return this.visible;
    }

    /** 当前步骤显示的提示文字。 */
    get currentMessage(): string {
        return this.message;
    }

    /** 当前高亮孔与遮罩的绘制数据，未显示时可能为 null。 */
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

    /** 输入应被遮罩拦截时返回 true，坐标须与高亮孔使用同一本地坐标系。 */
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

    /** 聚焦已注册的目标并等待点击，步骤作用域结束或目标失效会结束等待。 */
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
                        this.close();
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

    /** 以毫秒推进聚焦动画。 */
    step(dtMs: number): void {
        if (this.disposed || dtMs < 0 || !this.activeWait) return;
        const w = this.activeWait;
        if (!w.target.isCurrent() || this.host.isDestroyed(w.target.value) || !this.host.getActive(w.target.value)) {
            w.finish(new ForgeError('FORGE_GUIDE_TARGET_LOST', `Guide target lost: ${w.target.key}`));
            return;
        }
        if (w.focused) return;
        w.elapsedMs += dtMs;
        const progress = w.durationMs > 0 ? Math.min(1, w.elapsedMs / w.durationMs) : 1;
        this.currentFrame = interpolateFocusFrame(w.from, w.goal, progress);
        w.focused = progress >= 1;
    }

    /** 关闭当前高亮并结束尚未完成的等待。 */
    close(): void {
        if (this.activeWait) {
            this.activeWait.finish(new ForgeError('FORGE_GUIDE_FOCUS_CLOSED', 'Guide focus session closed'));
        }
        this.visible = false;
        this.message = '';
        this.currentFrame = null;
    }

    /** 关闭控制器并清理当前步骤。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.close();
    }
}
