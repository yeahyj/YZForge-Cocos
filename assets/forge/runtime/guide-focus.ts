import type { Disposable, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors';
import type { RuntimeNode } from './node-host';

/* ============================================================================
 * 1. Pure Cutout Mask Geometry & Corner-Exact Hit Testing
 *    (Distilled from `guide-focus.ts` — continuous rect/circle/rounded-rect lerp)
 * ========================================================================== */

export interface FocusRect {
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
    readonly top: number;
}

export type FocusShape = 'circle' | 'rect' | 'rounded-rect';

export interface FocusGeometry {
    readonly rect: FocusRect;
    readonly radius: number;
}

export interface FocusFrame {
    readonly hole: FocusGeometry;
    readonly shade: number;
}

export function intersectFocusRect(a: FocusRect, b: FocusRect): FocusRect | undefined {
    const out: FocusRect = {
        left: Math.max(a.left, b.left),
        bottom: Math.max(a.bottom, b.bottom),
        right: Math.min(a.right, b.right),
        top: Math.min(a.top, b.top),
    };
    return out.right > out.left && out.top > out.bottom ? out : undefined;
}

export function computeFocusGeometry(target: FocusRect, shape: FocusShape, padding = 8, radius = 12): FocusGeometry {
    if (shape === 'circle') {
        const r = Math.hypot(target.right - target.left, target.top - target.bottom) / 2 + padding;
        const cx = (target.left + target.right) / 2;
        const cy = (target.bottom + target.top) / 2;
        return {
            rect: { left: cx - r, right: cx + r, bottom: cy - r, top: cy + r },
            radius: r,
        };
    }
    const rect: FocusRect = {
        left: target.left - padding,
        bottom: target.bottom - padding,
        right: target.right + padding,
        top: target.top + padding,
    };
    return {
        rect,
        radius: shape === 'rect' ? 0 : Math.min(radius, (rect.right - rect.left) / 2, (rect.top - rect.bottom) / 2),
    };
}

export function interpolateFocusFrame(from: FocusFrame, target: FocusGeometry, progress: number): FocusFrame {
    const t = Math.min(1, Math.max(0, progress));
    const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const lerp = (a: number, b: number) => a + (b - a) * ease;
    return {
        hole: {
            rect: {
                left: lerp(from.hole.rect.left, target.rect.left),
                bottom: lerp(from.hole.rect.bottom, target.rect.bottom),
                right: lerp(from.hole.rect.right, target.rect.right),
                top: lerp(from.hole.rect.top, target.rect.top),
            },
            radius: lerp(from.hole.radius, target.radius),
        },
        shade: lerp(from.shade, 1),
    };
}

/**
 * Exact point-in-hollow check: blocks stray touches in the corners outside a circle or rounded-rect!
 */
export function isPointInsideFocus(hole: FocusGeometry, x: number, y: number): boolean {
    const { rect, radius } = hole;
    if (x < rect.left || x > rect.right || y < rect.bottom || y > rect.top) {
        return false;
    }
    const dx = x - Math.max(rect.left + radius, Math.min(rect.right - radius, x));
    const dy = y - Math.max(rect.bottom + radius, Math.min(rect.top - radius, y));
    return dx * dx + dy * dy <= radius * radius;
}

/* ============================================================================
 * 2. Scope-Bound GuideTargetRegistry (Protects Against Pooled Cell Reuse)
 * ========================================================================== */

export interface GuideTargetLease<T> {
    readonly key: string;
    readonly value: T;
    readonly scope: ScopeContract;
    isCurrent(): boolean;
}

export class GuideTargetRegistry<T = RuntimeNode> implements Disposable {
    private readonly entries = new Map<string, GuideTargetLease<T>>();
    private readonly waiters = new Map<string, Set<(target: GuideTargetLease<T>) => void>>();
    private disposed = false;

    register(key: string, value: T, owner: ScopeContract): () => void {
        forgeInvariant(!this.disposed, 'FORGE_GUIDE_DISPOSED', 'GuideTargetRegistry is disposed');
        forgeInvariant(
            typeof key === 'string' && key.trim().length > 0,
            'FORGE_GUIDE_TARGET_KEY',
            'Target key required',
        );
        forgeInvariant(
            !owner.disposed,
            'FORGE_SCOPE_DISPOSED',
            `Cannot register guide target "${key}" on disposed Scope`,
        );
        forgeInvariant(!this.entries.has(key), 'FORGE_GUIDE_TARGET_DUPLICATE', `Duplicate guide target "${key}"`);

        const targetScope = owner.child(`guide-target:${key}`);
        const lease: GuideTargetLease<T> = Object.freeze({
            key,
            value,
            scope: targetScope,
            isCurrent: () => this.entries.get(key) === lease && !targetScope.disposed,
        });
        this.entries.set(key, lease);

        targetScope.onDispose(() => {
            if (this.entries.get(key) === lease) {
                this.entries.delete(key);
            }
        });

        const waitingGroup = this.waiters.get(key);
        if (waitingGroup) {
            for (const notify of Array.from(waitingGroup)) {
                notify(lease);
            }
        }

        return () => {
            if (!targetScope.disposed) {
                targetScope.dispose();
            }
        };
    }

    get(key: string): GuideTargetLease<T> | undefined {
        const entry = this.entries.get(key);
        return entry?.isCurrent() ? entry : undefined;
    }

    wait(key: string, owner: ScopeContract): Promise<GuideTargetLease<T>> {
        forgeInvariant(
            typeof key === 'string' && key.trim().length > 0,
            'FORGE_GUIDE_TARGET_KEY',
            'Target key required',
        );
        if (owner.disposed) {
            return Promise.reject(new ForgeError('FORGE_SCOPE_DISPOSED', `Scope disposed waiting for "${key}"`));
        }
        const existing = this.get(key);
        if (existing) {
            return Promise.resolve(existing);
        }
        return new Promise<GuideTargetLease<T>>((resolve, reject) => {
            let group = this.waiters.get(key);
            if (!group) {
                group = new Set();
                this.waiters.set(key, group);
            }
            let detach = () => {};
            const cleanup = () => {
                group!.delete(onArrive);
                if (group!.size === 0) {
                    this.waiters.delete(key);
                }
                detach();
            };
            const onArrive = (target: GuideTargetLease<T>) => {
                cleanup();
                resolve(target);
            };
            group.add(onArrive);
            detach = owner.onDispose(() => {
                cleanup();
                reject(
                    new ForgeError('FORGE_SCOPE_DISPOSED', `Scope disposed while waiting for guide target "${key}"`),
                );
            });
        });
    }

    inspect(): { readonly targets: number; readonly waiters: number } {
        let waiterCount = 0;
        for (const group of this.waiters.values()) {
            waiterCount += group.size;
        }
        return Object.freeze({
            targets: this.entries.size,
            waiters: waiterCount,
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const entry of Array.from(this.entries.values())) {
            if (!entry.scope.disposed) entry.scope.dispose();
        }
        this.entries.clear();
        this.waiters.clear();
    }
}
