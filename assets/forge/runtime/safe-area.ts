import { forgeInvariant } from '../core/errors.ts';

// 安全区坐标转换、菜单胶囊避让及布局计算。

/** 控制 Widget 哪些边叠加安全区偏移，可用按位或组合多条边。 */
export enum SafeEdge {
    /** 适配顶部。 */
    Top = 1,
    /** 适配底部。 */
    Bottom = 2,
    /** 适配左侧。 */
    Left = 4,
    /** 适配右侧。 */
    Right = 8,
    /** 四条边都参与安全区适配。 */
    All = 15,
}

/** 控制安全边距是否取对侧的较大值，使内容保持居中。 */
export enum SafeSymmetry {
    /** 各边使用自己的实际边距。 */
    None = 0,
    /** 仅在横屏时将左右边距取为相同值。 */
    LandscapeSides = 1,
    /** 水平与垂直两个方向均使用对称边距。 */
    BothAxes = 2,
}

/** 矩形的四条边界。引擎视图坐标向上为正，宿主窗口矩形经 convertHostWindowRect 转换。 */
export interface SafeRect {
    /** 左边缘的横坐标。 */
    readonly left: number;
    /** 右边缘的横坐标。 */
    readonly right: number;
    /** 下边缘的纵坐标。 */
    readonly bottom: number;
    /** 上边缘的纵坐标。 */
    readonly top: number;
}

/** Widget 各边的偏移量，按对应边所用的绝对值或比例解释。 */
export interface SafeInsets {
    /** 顶部偏移。 */
    readonly top: number;
    /** 底部偏移。 */
    readonly bottom: number;
    /** 左侧偏移。 */
    readonly left: number;
    /** 右侧偏移。 */
    readonly right: number;
}

/** 小游戏上报的窗口尺寸和窗口相对屏幕的顶部偏移，单位为宿主逻辑像素。 */
export interface MiniGameMenuWindow {
    /** 窗口宽度。 */
    readonly windowWidth: number;
    /** 窗口高度。 */
    readonly windowHeight: number;
    /** 窗口上沿在屏幕中的纵坐标，省略时取 0。 */
    readonly screenTop?: number;
}

/** 顶栏控件避开胶囊与相邻区域后应采用的布局值。 */
export interface HudRowFitResult {
    /** 右侧控件需额外向内让出的距离。 */
    readonly rightInset: number;
    /** 顶栏应应用的缩放系数。 */
    readonly scale: number;
}

const EDGE_KEYS = ['top', 'bottom', 'left', 'right'] as const;
/** 顶栏左右控件组及胶囊之间保留的布局间距，数值为 16。 */
export const SAFE_HUD_ROW_GAP = 16;

function assertValidRect(rect: SafeRect): void {
    forgeInvariant(
        Number.isFinite(rect.left) &&
            Number.isFinite(rect.right) &&
            Number.isFinite(rect.bottom) &&
            Number.isFinite(rect.top) &&
            rect.right > rect.left &&
            rect.top > rect.bottom,
        'FORGE_SAFE_WIDGET_RECT',
        'SafeRect and reference bounds must have positive finite dimensions',
    );
}

/** 将小游戏左上原点的窗口矩形转为视图左下原点坐标，并裁到 clip。转换无有效面积时返回 undefined。 */
export function convertHostWindowRect(
    full: SafeRect,
    clip: SafeRect,
    win: MiniGameMenuWindow,
    rect: SafeRect,
): SafeRect | undefined {
    const { windowWidth, windowHeight, screenTop = 0 } = win;
    if (
        ![windowWidth, windowHeight, screenTop, rect.left, rect.right, rect.top, rect.bottom].every(Number.isFinite) ||
        windowWidth <= 0 ||
        windowHeight <= 0
    ) {
        return undefined;
    }
    const sx = (full.right - full.left) / windowWidth;
    const sy = (full.top - full.bottom) / windowHeight;
    const left = Math.max(clip.left, full.left + rect.left * sx);
    const right = Math.min(clip.right, full.left + rect.right * sx);
    const top = Math.min(clip.top, full.top - (rect.top - screenTop) * sy);
    const bottom = Math.max(clip.bottom, full.top - (rect.bottom - screenTop) * sy);
    return left < right && bottom < top ? { left, right, top, bottom } : undefined;
}

/** 将抖音安全区统一到视图坐标，同时处理横屏设备上报竖屏轴向的情况。 */
export function normalizeDouyinSafeRect(
    full: SafeRect,
    win: MiniGameMenuWindow,
    area: SafeRect & { readonly width?: number; readonly height?: number },
): SafeRect | undefined {
    const { windowWidth: w, windowHeight: h } = win;
    const { left, right, top, bottom, width = right - left, height = bottom - top } = area;
    if (
        !(right > left && bottom > top && left >= 0 && top >= 0) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        Math.abs(right - left - width) > 1 ||
        Math.abs(bottom - top - height) > 1
    ) {
        return undefined;
    }
    if (right <= w + 1 && bottom <= h + 1) {
        return convertHostWindowRect(full, full, win, area);
    }
    if (w <= h || right > h + 1 || bottom > w + 1) {
        return undefined;
    }
    const side = Math.max(top, w - bottom);
    const vertical = Math.max(left, h - right);
    return convertHostWindowRect(full, full, win, {
        left: side,
        right: w - side,
        top: vertical,
        bottom: h - vertical,
    });
}

/** 将小游戏菜单胶囊换算为视图坐标内的占用矩形，并限制在安全区内。 */
export function resolveMenuCapsuleRect(
    full: SafeRect,
    safe: SafeRect,
    win: MiniGameMenuWindow,
    capsule: SafeRect,
): SafeRect | undefined {
    return convertHostWindowRect(full, safe, win, capsule);
}

function splitNonOverlappingCandidates(safe: SafeRect, menu: SafeRect): SafeRect[] {
    return [
        { ...safe, top: menu.bottom },
        { ...safe, right: menu.left },
        { ...safe, left: menu.right },
        { ...safe, bottom: menu.top },
    ];
}

function pickLargestRect(fallback: SafeRect, candidates: readonly SafeRect[]): SafeRect {
    let best = fallback;
    let bestArea = 0;
    for (let i = 0; i < candidates.length; i++) {
        const r = candidates[i];
        const area = Math.max(0, r.right - r.left) * Math.max(0, r.top - r.bottom);
        if (area > bestArea) {
            best = r;
            bestArea = area;
        }
    }
    return best;
}

/** 在安全区中找出可避开菜单胶囊的最大候选矩形。 */
export function excludeMenuCapsule(
    full: SafeRect,
    safe: SafeRect,
    win: MiniGameMenuWindow,
    capsule: SafeRect,
): SafeRect {
    const menu = resolveMenuCapsuleRect(full, safe, win, capsule);
    if (!menu) return safe;
    return pickLargestRect(safe, splitNonOverlappingCandidates(safe, menu));
}

/** 根据屏幕中心、可用安全区、胶囊及目标宽高比，为居中面板计算可用矩形。 */
export function computeCenteredPanelRect(
    full: SafeRect,
    safe: SafeRect,
    menu: SafeRect | undefined,
    aspect: number,
): SafeRect {
    assertValidRect(safe);
    forgeInvariant(aspect > 0 && Number.isFinite(aspect), 'FORGE_SAFE_WIDGET_ASPECT', 'Panel aspect must be positive');
    const cx = (full.left + full.right) / 2;
    const cy = (full.bottom + full.top) / 2;
    const candidates = menu ? splitNonOverlappingCandidates(safe, menu) : [safe];
    let best: SafeRect | undefined;
    let bestFit = 0;
    let bestArea = 0;
    for (let i = 0; i < candidates.length; i++) {
        const r = candidates[i];
        const halfW = Math.min(cx - r.left, r.right - cx);
        const halfH = Math.min(cy - r.bottom, r.top - cy);
        if (halfW <= 0 || halfH <= 0) continue;
        const fit = Math.min(halfW / aspect, halfH);
        const area = halfW * halfH;
        if (fit > bestFit || (fit === bestFit && area > bestArea)) {
            best = { left: cx - halfW, right: cx + halfW, bottom: cy - halfH, top: cy + halfH };
            bestFit = fit;
            bestArea = area;
        }
    }
    return best ?? pickLargestRect(safe, candidates);
}

/** 用顶栏宽度、控件占位及胶囊位置计算右侧避让距离和整体缩放。 */
export function fitHudTopRow(
    menu: SafeRect | undefined,
    contentScale: number,
    width: number,
    rightGroup: SafeRect,
    leftGroupWidth: number,
): HudRowFitResult {
    const gap = SAFE_HUD_ROW_GAP;
    const baseScale = Math.min(1, width / (leftGroupWidth + gap - rightGroup.left));
    const baseRow: HudRowFitResult = { rightInset: 0, scale: baseScale };
    const screenScale = contentScale * baseScale;
    if (
        !menu ||
        menu.bottom >= rightGroup.top * screenScale ||
        menu.top <= rightGroup.bottom * screenScale ||
        menu.right <= rightGroup.left * screenScale ||
        menu.left >= (rightGroup.right + gap) * screenScale
    ) {
        return baseRow;
    }
    const menuLeft = menu.left / contentScale;
    const available = width + menuLeft;
    if (available <= 0) return baseRow;
    const scale = Math.min(baseScale, available / (leftGroupWidth + rightGroup.right - rightGroup.left + 2 * gap));
    return {
        rightInset: Math.max(0, (rightGroup.right + gap) * scale - menuLeft),
        scale,
    };
}

/** 按所选对称策略调整安全区，返回适合居中布局的视图矩形。 */
export function computeSymmetricSafeRect(viewport: SafeRect, safe: SafeRect, mode: SafeSymmetry): SafeRect {
    assertValidRect(viewport);
    assertValidRect(safe);
    forgeInvariant(
        mode === SafeSymmetry.None || mode === SafeSymmetry.LandscapeSides || mode === SafeSymmetry.BothAxes,
        'FORGE_SAFE_WIDGET_SYMMETRY',
        'Invalid SafeSymmetry mode',
    );
    let left = Math.max(0, safe.left - viewport.left);
    let right = Math.max(0, viewport.right - safe.right);
    let bottom = Math.max(0, safe.bottom - viewport.bottom);
    let top = Math.max(0, viewport.top - safe.top);

    if (
        mode === SafeSymmetry.BothAxes ||
        (mode === SafeSymmetry.LandscapeSides && viewport.right - viewport.left > viewport.top - viewport.bottom)
    ) {
        left = right = Math.max(left, right);
    }
    if (mode === SafeSymmetry.BothAxes) {
        top = bottom = Math.max(top, bottom);
    }
    const res: SafeRect = {
        left: viewport.left + left,
        right: viewport.right - right,
        bottom: viewport.bottom + bottom,
        top: viewport.top - top,
    };
    assertValidRect(res);
    return res;
}

/** 从 Widget 原始边距、参考矩形和安全区计算新偏移。mask 指定生效边，absolute 指定各边使用绝对单位还是比例。 */
export function computeSafeWidgetOffsets(
    reference: SafeRect,
    safe: SafeRect,
    base: SafeInsets,
    absolute: Readonly<Record<keyof SafeInsets, boolean>>,
    mask: number,
): SafeInsets {
    assertValidRect(reference);
    assertValidRect(safe);
    forgeInvariant(
        Number.isInteger(mask) && mask >= 0 && mask <= SafeEdge.All && EDGE_KEYS.every((k) => Number.isFinite(base[k])),
        'FORGE_SAFE_WIDGET_OFFSETS',
        'Invalid edge bitmask or base Widget offsets',
    );

    const width = reference.right - reference.left;
    const height = reference.top - reference.bottom;
    const gaps: SafeInsets = {
        top: Math.max(0, reference.top - safe.top),
        bottom: Math.max(0, safe.bottom - reference.bottom),
        left: Math.max(0, safe.left - reference.left),
        right: Math.max(0, reference.right - safe.right),
    };
    forgeInvariant(
        gaps.left + gaps.right < width && gaps.top + gaps.bottom < height,
        'FORGE_SAFE_WIDGET_OUTSIDE',
        'Reference node lies completely outside device safe area',
    );

    const out = { ...base };
    EDGE_KEYS.forEach((edge, idx) => {
        if (mask & (1 << idx)) {
            out[edge] += gaps[edge] / (absolute[edge] ? 1 : idx < 2 ? height : width);
        }
    });
    return out;
}
