import type { Disposable, ScopeContract } from '../contracts';
import { ForgeError, forgeInvariant } from '../core/errors.ts';
import type { RuntimeNode } from './node-host';

// 高亮区域的几何计算和圆角命中测试。

/** 引导覆盖层本地坐标中的矩形，以四条边的位置定义。 */
export interface FocusRect {
    /** 左边界的横坐标。 */
    readonly left: number;
    /** 下边界的纵坐标。 */
    readonly bottom: number;
    /** 右边界的横坐标。 */
    readonly right: number;
    /** 上边界的纵坐标。 */
    readonly top: number;
}

/** 引导高亮孔的外形，可选圆形、矩形或圆角矩形。 */
export type FocusShape = 'circle' | 'rect' | 'rounded-rect';

/** 当前高亮孔的包围矩形和圆角半径，用于绘制及命中测试。 */
export interface FocusGeometry {
    /** 高亮孔占据的矩形。 */
    readonly rect: FocusRect;
    /** 圆角或圆形使用的半径。 */
    readonly radius: number;
}

/** 一帧引导表现需要绘制的高亮孔和遮罩。 */
export interface FocusFrame {
    /** 高亮孔在此帧的几何信息。 */
    readonly hole: FocusGeometry;
    /** 周围遮罩的深浅值。 */
    readonly shade: number;
}

/** 求两个本地矩形的交集，没有正面积重叠时返回 undefined。 */
export function intersectFocusRect(a: FocusRect, b: FocusRect): FocusRect | undefined {
    const out: FocusRect = {
        left: Math.max(a.left, b.left),
        bottom: Math.max(a.bottom, b.bottom),
        right: Math.min(a.right, b.right),
        top: Math.min(a.top, b.top),
    };
    return out.right > out.left && out.top > out.bottom ? out : undefined;
}

/** 根据目标矩形、形状、留白和圆角半径计算高亮孔的位置与大小。 */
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

/** 在当前帧和目标几何间插值，progress 从 0 到 1，返回本次应绘制的孔和遮罩。 */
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

/** 判断本地坐标点是否在孔内，圆角处按真实边界判断。 */
export function isPointInsideFocus(hole: FocusGeometry, x: number, y: number): boolean {
    const { rect, radius } = hole;
    if (x < rect.left || x > rect.right || y < rect.bottom || y > rect.top) {
        return false;
    }
    const dx = x - Math.max(rect.left + radius, Math.min(rect.right - radius, x));
    const dy = y - Math.max(rect.bottom + radius, Math.min(rect.top - radius, y));
    return dx * dx + dy * dy <= radius * radius;
}

// 引导目标由作用域登记，节点复用后可识别旧目标。

/** 已注册的引导目标及其有效期，在异步等待后可用 isCurrent 再确认目标。 */
export interface GuideTargetLease<T> {
    /** 流程用来寻找目标的稳定标识。 */
    readonly key: string;
    /** 注册的目标节点或业务对象。 */
    readonly value: T;
    /** 此目标的生命周期。 */
    readonly scope: ScopeContract;
    /** 目标仍是当前注册项且有效时返回 true。 */
    isCurrent(): boolean;
}

/** 将页面中的节点注册为新手引导目标，使步骤可以等待尚未打开的界面。 */
export class GuideTargetRegistry<T = RuntimeNode> implements Disposable {
    private readonly entries = new Map<string, GuideTargetLease<T>>();
    private readonly waiters = new Map<string, Set<(target?: GuideTargetLease<T>) => void>>();
    private disposed = false;

    /** 将目标键与对象登记到 owner，返回可提前注销的函数。 */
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

    /** 取得当前有效目标。尚未注册或已失效时返回 undefined。 */
    get(key: string): GuideTargetLease<T> | undefined {
        const entry = this.entries.get(key);
        return entry?.isCurrent() ? entry : undefined;
    }

    /** 等待指定目标出现，owner 结束时停止等待。 */
    wait(key: string, owner: ScopeContract): Promise<GuideTargetLease<T>> {
        forgeInvariant(
            typeof key === 'string' && key.trim().length > 0,
            'FORGE_GUIDE_TARGET_KEY',
            'Target key required',
        );
        if (this.disposed)
            return Promise.reject(new ForgeError('FORGE_GUIDE_DISPOSED', 'GuideTargetRegistry is disposed'));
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
            const onArrive = (target?: GuideTargetLease<T>) => {
                cleanup();
                if (target) resolve(target);
                else reject(new ForgeError('FORGE_GUIDE_DISPOSED', `Registry disposed waiting for "${key}"`));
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

    /** 查看当前目标数量和等待者数量。 */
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

    /** 清理注册项并结束仍在等待的请求。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const group of this.waiters.values()) for (const notify of group) notify();
        for (const entry of Array.from(this.entries.values())) {
            if (!entry.scope.disposed) entry.scope.dispose();
        }
        this.entries.clear();
    }
}
