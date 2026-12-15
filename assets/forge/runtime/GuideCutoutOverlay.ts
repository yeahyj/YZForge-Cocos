import {
    _decorator,
    BlockInputEvents,
    Button,
    Camera,
    Canvas,
    Color,
    Component,
    game,
    Graphics,
    isValid,
    Label,
    Mask,
    Node,
    UITransform,
    Vec3,
    Widget,
} from 'cc';
import type { ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
import { onCocosFrame } from './cocos-frame.ts';
import {
    computeFocusGeometry,
    interpolateFocusFrame,
    intersectFocusRect,
    isPointInsideFocus,
    type FocusFrame,
    type FocusGeometry,
    type FocusRect,
    type GuideFocusStepOptions,
    type GuideTargetLease,
} from './guide.ts';

const { ccclass, property, requireComponent } = _decorator;

/** 已打开的 Creator 高亮引导会话，通常在一个引导流程中复用。 */
export interface CocosGuideFocusSession {
    /** 聚焦目标并等待目标点击。传入步骤选项及该步骤的作用域。 */
    waitForClick(
        target: GuideTargetLease<Node>,
        options: GuideFocusStepOptions,
        stepOwner: ScopeContract,
    ): Promise<void>;
    /** 关闭高亮遮罩并清理输入监听。 */
    close(): void;
}

/** Creator 引导遮罩内部正在执行的单步状态。 */
interface ActiveStepState {
    /** 本步等待操作的目标租约。 */
    target: GuideTargetLease<Node>;
    /** 本步使用的高亮和文字选项。 */
    options: GuideFocusStepOptions;
    /** 过渡起点的遮罩帧。 */
    from?: FocusFrame;
    /** 本步已播放的动画秒数。 */
    elapsedSec: number;
    /** 是否完成聚焦、可以点击目标。 */
    focused: boolean;
    /** 结束本步，传错误表示以失败结束等待。 */
    finish: (error?: unknown) => void;
}

function sameRect(a: FocusRect, b: FocusRect): boolean {
    return a.left === b.left && a.bottom === b.bottom && a.right === b.right && a.top === b.top;
}

/** 一次 Creator 引导遮罩会话内的步骤及已绘制数据。 */
interface SessionState {
    /** 当前等待玩家操作的步骤。 */
    step?: ActiveStepState;
    /** 当前要显示的遮罩帧。 */
    frame?: FocusFrame;
    /** 最近绘制过的视口与帧，用于避免重复绘制。 */
    drawn?: { bounds: FocusRect; frame: FocusFrame };
    /** 关闭会话，必要时把原因传给等待者。 */
    close: (error?: unknown) => void;
}

/** Creator 引导遮罩组件。把可视容器、反向遮罩、输入屏障与提示控件配置在同一预制体内。 */
@ccclass('forge.GuideCutoutOverlay')
@requireComponent(UITransform)
@requireComponent(Widget)
export class GuideCutoutOverlay extends Component {
    /** 引导表现的根节点。 */
    @property(Node) visual: Node | null = null;
    /** 用于挖出高亮区域的图形遮罩。 */
    @property(Mask) holeMask: Mask | null = null;
    /** 绘制周围暗色区域的 Graphics。 */
    @property(Graphics) shade: Graphics | null = null;
    /** 接收并按高亮孔判断是否拦截的输入节点。 */
    @property(Node) inputShield: Node | null = null;
    /** 绘制高亮轮廓的 Graphics。 */
    @property(Graphics) outline: Graphics | null = null;
    /** 显示当前步骤提示的文字组件。 */
    @property(Label) messageLabel: Label | null = null;
    /** 可选跳过入口对应的按钮。 */
    @property(Button) skipButton: Button | null = null;

    private alignedWidth = -1;
    private alignedHeight = -1;
    private session?: SessionState;

    /** 打开一个归属 owner 的高亮会话，可传玩家点击跳过时的回调。 */
    begin(owner: ScopeContract, onSkip?: () => void): CocosGuideFocusSession {
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'GuideCutoutOverlay owner Scope is disposed');
        forgeInvariant(!this.session, 'FORGE_GUIDE_FOCUS_BUSY', 'GuideCutoutOverlay already has an active session');
        forgeInvariant(
            this.enabledInHierarchy &&
                this.visual?.parent === this.node &&
                this.holeMask?.node.parent === this.visual &&
                this.shade?.node.parent === this.holeMask.node &&
                this.holeMask.type === Mask.Type.GRAPHICS_STENCIL &&
                this.holeMask.inverted &&
                this.outline?.node.parent === this.visual &&
                Boolean(this.messageLabel) &&
                this.inputShield?.parent === this.visual &&
                Boolean(this.inputShield.getComponent(BlockInputEvents)),
            'FORGE_GUIDE_FOCUS_SETUP',
            'Configure inverted GRAPHICS_STENCIL Mask, shade, outline, inputShield, and messageLabel',
        );

        const shield = this.inputShield!.getComponent(UITransform)!;
        forgeInvariant(Boolean(shield), 'FORGE_GUIDE_FOCUS_SETUP', 'inputShield requires UITransform');

        const unbind: Array<() => void> = [];
        const session: SessionState = {
            close: (error = new ForgeError('FORGE_GUIDE_FOCUS_CLOSED', 'Guide focus session closed')) => {
                if (this.session !== session) return;
                session.step?.finish(error);
                this.session = undefined;
                for (let i = 0; i < unbind.length; i++) unbind[i]();
                if (isValid(this.visual, true)) this.visual!.active = false;
            },
        };
        this.session = session;

        const originalHitTest = shield.hitTest;
        shield.hitTest = (point, windowId = 0) => {
            if (!originalHitTest.call(shield, point, windowId)) return false;
            const step = session.step;
            if (!step?.focused || !session.frame || !step.target.isCurrent()) return true;
            const local = this.node
                .getComponent(UITransform)!
                .convertToNodeSpaceAR(this.resolveCamera().screenToWorld(new Vec3(point.x, point.y, 0)));
            return !(
                isPointInsideFocus(session.frame.hole, local.x, local.y) &&
                step.target.value.getComponent(UITransform)!.hitTest(point, windowId)
            );
        };
        unbind.push(() => {
            if (isValid(shield, true)) shield.hitTest = originalHitTest;
        });

        if (this.skipButton) {
            this.skipButton.node.active = Boolean(onSkip);
            const onSkipClick = () => {
                try {
                    onSkip?.();
                } catch (err) {
                    session.close(err);
                }
            };
            this.skipButton.node.on(Button.EventType.CLICK, onSkipClick);
            unbind.push(() => {
                if (isValid(this.skipButton, true)) this.skipButton!.node.off(Button.EventType.CLICK, onSkipClick);
            });
        }

        unbind.push(
            onCocosFrame(
                'layout',
                () => {
                    if (session.step) session.step.elapsedSec += Math.max(0, game.deltaTime);
                    this.draw();
                },
                owner,
            ),
            owner.onDispose(() => session.close()),
        );

        return {
            waitForClick: (target, opts, stepOwner) => this.waitForClickInternal(session, target, opts, stepOwner),
            close: () => session.close(),
        };
    }

    /** 组件被停用时结束当前步骤等待。 */
    onDisable(): void {
        this.session?.close(new ForgeError('FORGE_GUIDE_FOCUS_DISABLED', 'GuideCutoutOverlay disabled'));
    }

    /** 组件销毁时关闭会话并解除监听。 */
    onDestroy(): void {
        this.session?.close(new ForgeError('FORGE_GUIDE_FOCUS_DESTROYED', 'GuideCutoutOverlay destroyed'));
    }

    private waitForClickInternal(
        session: SessionState,
        target: GuideTargetLease<Node>,
        options: GuideFocusStepOptions,
        stepOwner: ScopeContract,
    ): Promise<void> {
        forgeInvariant(!stepOwner.disposed, 'FORGE_SCOPE_DISPOSED', 'Step Scope is disposed');
        forgeInvariant(this.session === session, 'FORGE_GUIDE_FOCUS_CLOSED', 'Focus session already closed');
        forgeInvariant(!session.step, 'FORGE_GUIDE_FOCUS_BUSY', 'Previous step still waiting');
        forgeInvariant(
            target.isCurrent() &&
                isValid(target.value, true) &&
                Boolean(target.value.getComponent(Button)) &&
                !target.value.isChildOf(this.node) &&
                target.value !== this.node,
            'FORGE_GUIDE_TARGET_INVALID',
            'Target must be a valid Button outside the overlay subtree',
        );

        return new Promise<void>((resolve, reject) => {
            const node = target.value;
            const unbind: Array<() => void> = [];
            const step: ActiveStepState = {
                target,
                options: { ...options },
                from: session.frame,
                elapsedSec: 0,
                focused: false,
                finish: (err?: unknown) => {
                    if (session.step !== step) return;
                    session.step = undefined;
                    for (let i = 0; i < unbind.length; i++) unbind[i]();
                    if (err !== undefined) {
                        if (isValid(this.visual, true)) this.visual!.active = false;
                        reject(err);
                    } else resolve();
                },
            };
            session.step = step;

            const onClicked = () => {
                if (step.focused && target.isCurrent()) step.finish();
            };
            node.on(Button.EventType.CLICK, onClicked);
            unbind.push(() => {
                if (isValid(node, true)) node.off(Button.EventType.CLICK, onClicked);
            });
            unbind.push(
                stepOwner.onDispose(() => step.finish(new ForgeError('FORGE_SCOPE_DISPOSED', 'Step cancelled'))),
            );
            unbind.push(
                target.scope.onDispose(() =>
                    step.finish(new ForgeError('FORGE_GUIDE_TARGET_LOST', `Target lost: ${target.key}`)),
                ),
            );

            this.messageLabel!.string = options.message;
            this.visual!.active = true;
            this.inputShield!.active = true;
            this.draw();
        });
    }

    private computeRect(node: Node, root: UITransform): FocusRect {
        const transform = node.getComponent(UITransform);
        forgeInvariant(Boolean(transform), 'FORGE_GUIDE_TARGET_INVALID', 'Target missing UITransform');
        let left = Infinity,
            bottom = Infinity,
            right = -Infinity,
            top = -Infinity;
        const point = new Vec3();
        for (let i = 0; i < 4; i++) {
            point.set(
                ((i & 1) - transform!.anchorX) * transform!.width,
                ((i >> 1) - transform!.anchorY) * transform!.height,
                0,
            );
            transform!.convertToWorldSpaceAR(point, point);
            root.convertToNodeSpaceAR(point, point);
            left = Math.min(left, point.x);
            right = Math.max(right, point.x);
            bottom = Math.min(bottom, point.y);
            top = Math.max(top, point.y);
        }
        return { left, bottom, right, top };
    }

    private resolveCamera(): Camera {
        let canvas: Canvas | null = null;
        for (let n: Node | null = this.node; n && !canvas; n = n.parent) canvas = n.getComponent(Canvas);
        const cam = canvas?.cameraComponent;
        forgeInvariant(
            Boolean(cam?.camera) && cam!.projection === Camera.ProjectionType.ORTHO,
            'FORGE_GUIDE_FOCUS_CAMERA',
            'GuideCutoutOverlay requires an orthographic Canvas camera',
        );
        return cam!;
    }

    private computeViewport(root: UITransform): FocusRect {
        const cam = this.resolveCamera();
        const win = cam.camera.window;
        const vp = cam.rect;
        const a = root.convertToNodeSpaceAR(cam.screenToWorld(new Vec3(vp.x * win.width, vp.y * win.height, 0)));
        const b = root.convertToNodeSpaceAR(
            cam.screenToWorld(new Vec3((vp.x + vp.width) * win.width, (vp.y + vp.height) * win.height, 0)),
        );
        return {
            left: Math.min(a.x, b.x),
            bottom: Math.min(a.y, b.y),
            right: Math.max(a.x, b.x),
            top: Math.max(a.y, b.y),
        };
    }

    private drawHolePath(g: Graphics, hole: FocusGeometry): void {
        const { rect, radius } = hole;
        const w = rect.right - rect.left;
        const h = rect.top - rect.bottom;
        if (Math.abs(w - h) < 0.0001 && Math.abs(radius * 2 - w) < 0.0001) {
            g.circle((rect.left + rect.right) / 2, (rect.bottom + rect.top) / 2, radius);
        } else if (radius > 0) {
            g.roundRect(rect.left, rect.bottom, w, h, radius);
        } else {
            g.rect(rect.left, rect.bottom, w, h);
        }
    }

    private draw(): void {
        const session = this.session;
        if (!session || (!session.step && !session.frame)) return;
        try {
            const root = this.node.getComponent(UITransform)!;
            this.node.getComponent(Widget)?.updateAlignment();
            if (root.width !== this.alignedWidth || root.height !== this.alignedHeight) {
                for (const widget of this.visual!.getComponentsInChildren(Widget)) {
                    if (widget.enabled) widget.updateAlignment();
                }
                this.alignedWidth = root.width;
                this.alignedHeight = root.height;
            }

            const bounds = this.computeViewport(root);

            const step = session.step;
            if (step) {
                const node = step.target.value;
                const button = node.getComponent(Button);
                forgeInvariant(
                    step.target.isCurrent() &&
                        isValid(node, true) &&
                        node.activeInHierarchy &&
                        Boolean(button?.enabledInHierarchy) &&
                        Boolean(button?.interactable),
                    'FORGE_GUIDE_TARGET_LOST',
                    'Target node became invalid or non-interactable',
                );

                let visible = intersectFocusRect(bounds, this.computeRect(node, root));
                for (let anc = node.parent; anc && visible; anc = anc.parent) {
                    if (anc.getComponent(Mask)?.enabledInHierarchy) {
                        visible = intersectFocusRect(visible, this.computeRect(anc, root));
                    }
                }
                forgeInvariant(Boolean(visible), 'FORGE_GUIDE_TARGET_LOST', 'Target clipped outside visible mask');

                const goal = computeFocusGeometry(
                    visible!,
                    step.options.shape ?? 'rounded-rect',
                    step.options.padding ?? 8,
                    step.options.radius ?? 12,
                );
                step.from ??= { hole: { rect: bounds, radius: 0 }, shade: 0 };
                const durSec = (step.options.durationMs ?? 550) / 1000;
                const progress = durSec > 0 ? step.elapsedSec / durSec : 1;
                session.frame = interpolateFocusFrame(step.from, goal, progress);
                step.focused = progress >= 1;
            }

            const frame = session.frame!;
            const last = session.drawn;
            if (
                last &&
                sameRect(last.bounds, bounds) &&
                sameRect(last.frame.hole.rect, frame.hole.rect) &&
                last.frame.hole.radius === frame.hole.radius &&
                last.frame.shade === frame.shade
            )
                return;
            const shield = this.inputShield!.getComponent(UITransform)!;
            shield.setAnchorPoint(0.5, 0.5);
            shield.setContentSize(bounds.right - bounds.left, bounds.top - bounds.bottom);
            shield.node.setPosition((bounds.left + bounds.right) / 2, (bounds.bottom + bounds.top) / 2);
            session.drawn = { bounds, frame };
            const maskGraphics = this.holeMask!.node.getComponent(Graphics)!;
            maskGraphics.clear();
            this.drawHolePath(maskGraphics, frame.hole);
            maskGraphics.fill();

            const shade = this.shade!;
            shade.clear();
            shade.fillColor = new Color(48, 52, 60, Math.round(205 * frame.shade));
            shade.rect(bounds.left, bounds.bottom, bounds.right - bounds.left, bounds.top - bounds.bottom);
            shade.fill();

            const outline = this.outline!;
            outline.clear();
            outline.strokeColor = new Color(255, 255, 255, Math.round(255 * frame.shade));
            outline.lineWidth = 3;
            outline.lineJoin = Graphics.LineJoin.ROUND;
            this.drawHolePath(outline, frame.hole);
            outline.stroke();
        } catch (err) {
            session.close(err);
        }
    }
}
