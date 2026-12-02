import { forgeInvariant } from '../core/errors';

/* ============================================================================
 * Pure Safe-Area & Mini-Game Capsule Avoidance Layout Math
 * Distilled & purified from `safe-widget-layout.ts` (zero engine dependencies).
 * ========================================================================== */

export enum SafeEdge {
    Top = 1,
    Bottom = 2,
    Left = 4,
    Right = 8,
    All = 15,
}

export enum SafeSymmetry {
    None = 0,
    LandscapeSides = 1,
    BothAxes = 2,
}

export interface SafeRect {
    readonly left: number;
    readonly right: number;
    readonly bottom: number;
    readonly top: number;
}

export interface SafeInsets {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
}

export interface MiniGameMenuWindow {
    readonly windowWidth: number;
    readonly windowHeight: number;
    readonly screenTop?: number;
}

export interface HudRowFitResult {
    readonly rightInset: number;
    readonly scale: number;
}

const EDGE_KEYS = ['top', 'bottom', 'left', 'right'] as const;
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

/**
 * Converts top-left logical pixel rect (WeChat/Douyin host coordinates) into bottom-left view coordinates.
 */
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

/**
 * Handles Douyin's landscape quirk where `safeArea` may occasionally report portrait axes.
 */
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

/**
 * Computes idempotent Widget edge offsets from `base` without accumulating across repeated resizes!
 */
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
