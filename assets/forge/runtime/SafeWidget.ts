import {
    _decorator,
    BitMask,
    Camera,
    Canvas,
    Component,
    Enum,
    isValid,
    Node,
    screen,
    sys,
    UITransform,
    Vec3,
    view,
    Widget,
} from 'cc';
import { PREVIEW } from 'cc/env';
import { Scope } from '../core/scope';
import { watchCocosViewport } from './cocos-viewport';
import { forgeInvariant } from '../core/errors';
import {
    computeCenteredPanelRect,
    computeSafeWidgetOffsets,
    computeSymmetricSafeRect,
    excludeMenuCapsule,
    normalizeDouyinSafeRect,
    resolveMenuCapsuleRect,
    SafeEdge,
    SafeSymmetry,
    type MiniGameMenuWindow,
    type SafeInsets,
    type SafeRect,
} from './safe-area';

const { ccclass, property, requireComponent, disallowMultiple, executionOrder } = _decorator;

const EdgeBitMask = BitMask({
    Top: SafeEdge.Top,
    Bottom: SafeEdge.Bottom,
    Left: SafeEdge.Left,
    Right: SafeEdge.Right,
});

const SymmetryEnum = Enum({
    None: SafeSymmetry.None,
    LandscapeSides: SafeSymmetry.LandscapeSides,
    BothAxes: SafeSymmetry.BothAxes,
});

const SIDES = ['top', 'bottom', 'left', 'right'] as const;

/** 小游戏窗口信息，额外携带实际屏幕尺寸与安全区。 */
interface HostWindowInfo extends MiniGameMenuWindow {
    /** 可取得的屏幕宽度。 */
    screenWidth?: number;
    /** 可取得的屏幕高度。 */
    screenHeight?: number;
    /** 宿主坐标系内的安全边界和可选尺寸。 */
    safeArea?: SafeRect & { width?: number; height?: number };
}

/** 获取小游戏菜单位置和旋转通知所需的宿主接口。 */
interface MiniGameMenuHost {
    /** 读取当前窗口的逻辑尺寸。 */
    getWindowInfo?(): MiniGameMenuWindow;
    /** 同步读取屏幕、安全区和窗口信息。 */
    getSystemInfoSync?(): HostWindowInfo;
    /** 读取宿主菜单按钮区的布局矩形。 */
    getMenuButtonLayout?(): SafeRect;
    /** 获取菜单胶囊的外接矩形。 */
    getMenuButtonBoundingClientRect?(): SafeRect;
    /** 监听设备方向变化以便重新测量。 */
    onDeviceOrientationChange?(handler: () => void): void;
    /** 解除方向变化监听。 */
    offDeviceOrientationChange?(handler: () => void): void;
}

const hostGlobals = globalThis as typeof globalThis & { tt?: MiniGameMenuHost; wx?: MiniGameMenuHost };

function resolveMiniGameHost(): MiniGameMenuHost | undefined {
    return hostGlobals.tt?.getMenuButtonLayout ? hostGlobals.tt : (hostGlobals.wx ?? hostGlobals.tt);
}

function readPlatformScreen(
    full: SafeRect,
    includeMenu: boolean,
): { win: MiniGameMenuWindow; safe?: SafeRect; menu?: SafeRect } | undefined {
    const host = resolveMiniGameHost();
    if (!host) return undefined;
    let win: MiniGameMenuWindow | undefined;
    let safe: SafeRect | undefined;
    try {
        if (host === hostGlobals.tt) {
            const info = host.getSystemInfoSync?.();
            win =
                info?.screenWidth && info.screenHeight
                    ? { windowWidth: info.screenWidth, windowHeight: info.screenHeight }
                    : (info ?? host.getWindowInfo?.());
            if (win && info?.safeArea) {
                safe = normalizeDouyinSafeRect(full, win, info.safeArea);
            }
        } else if (includeMenu) {
            win = host.getWindowInfo?.() ?? host.getSystemInfoSync?.();
        }
        if (win && includeMenu) {
            const menu = host.getMenuButtonLayout?.() ?? host.getMenuButtonBoundingClientRect?.();
            return { win, safe, menu };
        }
    } catch {
        /* Keep hardware safe rect fallback on transient host error */
    }
    return win ? { win, safe } : undefined;
}

function readEngineSafeRect(full: SafeRect): SafeRect {
    try {
        const native = sys.getSafeAreaRect(false);
        const left = Math.max(full.left, native.x);
        const bottom = Math.max(full.bottom, native.y);
        const right = Math.min(full.right, native.x + native.width);
        const top = Math.min(full.top, native.y + native.height);
        if (right > left && top > bottom) {
            return { left, right, top, bottom };
        }
    } catch {
        /* Fallback to full rect when older mini-game runtime lacks safeArea */
    }
    return full;
}

/** Creator 安全区适配组件，配置要避让的边、菜单胶囊及对称规则，随视口变化重新排版。 */
@ccclass('forge.SafeWidget')
@requireComponent([Widget, UITransform])
@executionOrder(120)
@disallowMultiple
export class SafeWidget extends Component {
    /** 通过 SafeEdge 位组合选择参与适配的边。 */
    @property({ type: EdgeBitMask }) edges: number = SafeEdge.All;
    /** 是否为宿主菜单胶囊留出空间。 */
    @property avoidPlatformMenu = false;
    /** 控制横屏或双轴居中时如何处理两侧安全边距。 */
    @property({ type: SymmetryEnum }) symmetry: SafeSymmetry = SafeSymmetry.None;
    /** 开启后使用预览边距模拟安全区。 */
    @property simulate = false;
    /** 模拟的顶部安全边距。 */
    @property({ min: 0 }) previewTop = 0;
    /** 模拟的底部安全边距。 */
    @property({ min: 0 }) previewBottom = 0;
    /** 模拟的左侧安全边距。 */
    @property({ min: 0 }) previewLeft = 0;
    /** 模拟的右侧安全边距。 */
    @property({ min: 0 }) previewRight = 0;

    private base?: SafeInsets;
    private viewportScope?: Scope;
    private invalidate?: () => void;
    private screenSafe?: SafeRect;
    private screenMenu?: SafeRect;
    private panelAspect?: number;
    private watchedRef?: Node;
    private readonly refOff: Array<() => void> = [];

    private readonly markDirty = () => {
        this.invalidate?.();
    };
    private readonly onParentChanged = () => {
        this.watchedRef = undefined;
        this.invalidate?.();
    };

    /** 开始监听布局与视口变化，应用安全区。 */
    onEnable(): void {
        const widget = this.getComponent(Widget)!;
        this.base = { top: widget.top, bottom: widget.bottom, left: widget.left, right: widget.right };
        const scope = (this.viewportScope = new Scope('safe-widget'));
        this.invalidate = watchCocosViewport(
            scope,
            () => {
                this.screenSafe = undefined;
                this.tryRefresh();
            },
            this.node,
            false,
        );
        this.node.on(Node.EventType.PARENT_CHANGED, this.onParentChanged, this);
        scope.onDispose(() => this.node.off(Node.EventType.PARENT_CHANGED, this.onParentChanged, this));
        this.tryRefresh();
        this.invalidate();
    }

    /** 解除视口、节点与调度监听。 */
    onDisable(): void {
        this.viewportScope?.dispose();
        this.viewportScope = undefined;
        this.invalidate = undefined;
        this.refOff.splice(0).forEach((off) => off());
        this.watchedRef = undefined;
        if (this.base && isValid(this.node, true)) {
            const widget = this.getComponent(Widget);
            if (widget) {
                SIDES.forEach((side) => {
                    widget[side] = this.base![side];
                });
                if (widget.enabledInHierarchy) widget.updateAlignment();
            }
        }
        this.base = undefined;
    }

    /** 更新作为安全区计算起点的设计边距。 */
    setBaseOffsets(values: Partial<SafeInsets>): void {
        forgeInvariant(
            Boolean(this.base) && this.enabledInHierarchy,
            'FORGE_SAFE_WIDGET_DISABLED',
            'Enable SafeWidget first',
        );
        const next = { ...this.base!, ...values };
        forgeInvariant(
            SIDES.every((s) => Number.isFinite(next[s])),
            'FORGE_SAFE_WIDGET_OFFSETS',
            'Finite offsets required',
        );
        this.base = next;
        this.refresh();
    }

    /** 按当前视口、宿主安全区与基础边距重新计算布局。 */
    refresh(): void {
        this.screenSafe = undefined;
        this.align();
    }

    private tryRefresh(): void {
        try {
            this.align();
        } catch {
            // The next hierarchy or viewport notification retries after the Canvas has mounted.
        }
    }

    private align(): void {
        forgeInvariant(
            Boolean(this.base) && this.enabledInHierarchy,
            'FORGE_SAFE_WIDGET_DISABLED',
            'Enable SafeWidget first',
        );
        const widget = this.getComponent(Widget)!;
        const reference = widget.target ?? this.node.parent;
        forgeInvariant(
            widget.enabled &&
                Boolean(reference) &&
                reference !== this.node &&
                this.node.isChildOf(reference!) &&
                !this.getComponent('cc.SafeArea'),
            'FORGE_SAFE_WIDGET_SETUP',
            'Requires enabled Widget, ancestor reference node, and no co-located cc.SafeArea',
        );

        const transform = reference!.getComponent(UITransform);
        let canvas: Canvas | null = null;
        for (let n: Node | null = this.node; n && !canvas; n = n.parent) canvas = n.getComponent(Canvas);
        const camera = canvas?.cameraComponent;
        forgeInvariant(
            Boolean(transform) &&
                Boolean(canvas) &&
                Boolean(camera?.camera) &&
                camera!.projection === Camera.ProjectionType.ORTHO,
            'FORGE_SAFE_WIDGET_SETUP',
            'SafeWidget requires an orthographic Canvas camera',
        );

        const vp = view.getViewportRect();
        const sx = view.getScaleX();
        const sy = view.getScaleY();
        const winSize = screen.windowSize;
        const full: SafeRect = {
            left: -vp.x / sx,
            bottom: -vp.y / sy,
            right: (winSize.width - vp.x) / sx,
            top: (winSize.height - vp.y) / sy,
        };
        const safe = (this.screenSafe ??= this.computeScreenSafe(full));
        const convert = (x: number, y: number) =>
            transform!.convertToNodeSpaceAR(camera!.screenToWorld(new Vec3(x * sx + vp.x, y * sy + vp.y, 0)));
        const a = convert(safe.left, safe.bottom);
        const b = convert(safe.right, safe.top);
        const localSafe: SafeRect = {
            left: Math.min(a.x, b.x),
            right: Math.max(a.x, b.x),
            bottom: Math.min(a.y, b.y),
            top: Math.max(a.y, b.y),
        };
        const bounds: SafeRect = {
            left: -transform!.anchorX * transform!.width,
            right: (1 - transform!.anchorX) * transform!.width,
            bottom: -transform!.anchorY * transform!.height,
            top: (1 - transform!.anchorY) * transform!.height,
        };
        const aligned =
            (widget.isAlignTop ? SafeEdge.Top : 0) |
            (widget.isAlignBottom ? SafeEdge.Bottom : 0) |
            (widget.isAlignLeft ? SafeEdge.Left : 0) |
            (widget.isAlignRight ? SafeEdge.Right : 0);

        const offsets = computeSafeWidgetOffsets(
            bounds,
            localSafe,
            this.base!,
            {
                top: widget.isAbsoluteTop,
                bottom: widget.isAbsoluteBottom,
                left: widget.isAbsoluteLeft,
                right: widget.isAbsoluteRight,
            },
            this.edges & aligned,
        );
        SIDES.forEach((side) => {
            widget[side] = offsets[side];
        });
        widget.updateAlignment();

        if (this.watchedRef === reference) return;
        this.watchedRef = reference!;
        this.refOff.splice(0).forEach((off) => off());
        for (let n: Node | null = reference; n; n = n.parent) {
            const held = n;
            for (const evt of [
                Node.EventType.SIZE_CHANGED,
                Node.EventType.ANCHOR_CHANGED,
                Node.EventType.TRANSFORM_CHANGED,
                Node.EventType.PARENT_CHANGED,
            ]) {
                const fn = evt === Node.EventType.PARENT_CHANGED ? this.onParentChanged : this.markDirty;
                held.on(evt, fn, this);
                this.refOff.push(() => {
                    if (isValid(held)) held.off(evt, fn, this);
                });
            }
        }
    }

    private computeScreenSafe(full: SafeRect): SafeRect {
        const platform = readPlatformScreen(full, this.avoidPlatformMenu);
        let safe = platform?.safe ?? readEngineSafeRect(full);
        if (PREVIEW && this.simulate) {
            safe = {
                left: full.left + Math.max(0, this.previewLeft),
                right: full.right - Math.max(0, this.previewRight),
                bottom: full.bottom + Math.max(0, this.previewBottom),
                top: full.top - Math.max(0, this.previewTop),
            };
        }
        this.screenMenu = platform?.menu ? resolveMenuCapsuleRect(full, safe, platform.win, platform.menu) : undefined;
        if (this.panelAspect !== undefined) {
            return computeCenteredPanelRect(full, safe, this.screenMenu, this.panelAspect);
        }
        if (this.avoidPlatformMenu && platform?.menu) {
            safe = excludeMenuCapsule(full, safe, platform.win, platform.menu);
        }
        return computeSymmetricSafeRect(full, safe, this.symmetry);
    }
}
