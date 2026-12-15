import type { AssetCacheContract, AssetKey, ScopeContract, VirtualListHandle } from '../contracts';
import { effect, untracked } from '../core/signals.ts';
import { SpriteSlotBinder } from './sprite-slot.ts';
import { ViewMotion, type MotionHandle, type MotionOptions } from './view-motion.ts';

/** 可直接传 ReadonlySignal、computed 或读取若干信号的同步函数。 */
export type BindingSource<T> = () => T;

/** format 接收未取整的当前插值。默认四舍五入为整数。 */
export interface NumberBindingOptions extends MotionOptions {
    readonly format?: (value: number) => string;
}

type LabelTarget = { string: string };
type ColorValue = { readonly r: number; readonly g: number; readonly b: number; readonly a: number };

/** 一次视图挂载使用一个绑定器。只追踪数据源里的读取，宿主写入与动画不收集依赖。 */
export class ViewBindings {
    private animations?: ViewMotion;

    constructor(
        readonly owner: ScopeContract,
        private readonly visualOwner: ScopeContract = owner,
        private readonly subscribeFrame?: (step: (deltaMs: number) => void) => () => void,
    ) {}

    /** 仅在首次使用动效时创建，静态视图无需注册逐帧任务。 */
    get motion(): ViewMotion {
        return (this.animations ??= new ViewMotion(this.owner, this.subscribeFrame));
    }

    /** 写入文本。数字按 String 转换，最终字符串相同时跳过赋值。 */
    bindText(target: LabelTarget, source: BindingSource<string | number>): void {
        this.observe(
            () => String(source()),
            (text) => writeText(target, text),
        );
    }

    /** 与按钮的可交互状态同步，保留宿主组件本身的启用状态。 */
    bindEnabled(target: { interactable: boolean }, source: BindingSource<boolean>): void {
        this.observe(source, (value) => {
            if (target.interactable !== value) target.interactable = value;
        });
    }

    /** 控制本节点的激活状态，父节点的显隐不影响绑定值。 */
    bindVisible(target: { active: boolean }, source: BindingSource<boolean>): void {
        this.observe(source, (value) => {
            if (target.active !== value) target.active = value;
        });
    }

    /** 刷新勾选状态而不触发 Toggle 的交互事件。 */
    bindSelected(
        target: { readonly isChecked: boolean; setIsCheckedWithoutNotify(checked: boolean): void },
        source: BindingSource<boolean>,
    ): void {
        this.observe(source, (value) => {
            if (target.isChecked !== value) target.setIsCheckedWithoutNotify(value);
        });
    }

    /** 比较 RGBA 分量，派生函数新建的同色对象不会触发重绘。 */
    bindColor<T extends ColorValue>(target: { color: T }, source: BindingSource<T>): void {
        this.observe(source, (next) => {
            const prev = target.color;
            if (prev.r !== next.r || prev.g !== next.g || prev.b !== next.b || prev.a !== next.a) target.color = next;
        });
    }

    /** 传入新的只读数组时更新虚拟列表，保留当前滚动位置。 */
    bindList<T>(target: Pick<VirtualListHandle<T>, 'setItems'>, source: BindingSource<readonly T[]>): void {
        this.observe(source, (items) => target.setItems(items));
    }

    /** 限制进度在 0 到 1，传入动效选项时从当前显示值平滑切换。 */
    bindProgress(target: { progress: number }, source: BindingSource<number>, options?: MotionOptions): void {
        this.bindScalar(
            () => clampProgress(source()),
            (value) => {
                const next = clampProgress(value);
                if (target.progress !== next) target.progress = next;
            },
            options,
        );
    }

    /** 首次显示立即赋值。滚动途中再次变化时从当前插值开始。 */
    bindNumber(target: LabelTarget, source: BindingSource<number>, options: NumberBindingOptions = {}): void {
        const format = options.format ?? ((n) => String(Math.round(n)));
        this.bindScalar(source, (value) => writeText(target, format(value)), options);
    }

    /** 复用 SpriteSlotBinder 的并发换图保护。交互结束时停止更新，退场后恢复原图并释放租约。 */
    bindSprite<T>(
        target: { readonly name: string; spriteFrame: T | null },
        source: BindingSource<AssetKey<'SpriteFrame'> | null>,
        cache: AssetCacheContract,
        valid: (object: unknown) => boolean = () => true,
    ): void {
        this.bindVisualAsset(target, 'spriteFrame', source, cache, valid);
    }

    /** 字体与精灵帧共用租约和迟到结果保护，退场结束后恢复初始字体。 */
    bindFont<T>(
        target: { readonly name: string; font: T | null },
        source: BindingSource<AssetKey<'Font'> | null>,
        cache: AssetCacheContract,
        valid: (object: unknown) => boolean = () => true,
    ): void {
        this.bindVisualAsset(target, 'font', source, cache, valid);
    }

    private bindVisualAsset<K extends 'spriteFrame' | 'font', T>(
        target: { readonly name: string } & Record<K, T | null>,
        field: K,
        source: BindingSource<AssetKey<'SpriteFrame' | 'Font'> | null>,
        cache: AssetCacheContract,
        valid: (object: unknown) => boolean,
    ): void {
        const slotTarget: Record<K, T | null> = target;
        const original = slotTarget[field];
        let last = original;
        const visual = this.visualOwner;
        const restore = () => {
            if (!valid(target) || slotTarget[field] !== last) return;
            const initial = original !== null && valid(original) ? original : null;
            if (slotTarget[field] !== initial) slotTarget[field] = initial;
        };
        const slot = new SpriteSlotBinder(
            {
                isDestroyed: () => !valid(target),
                setSpriteAsset: (_, asset) => {
                    // 子作用域先释放。此时应在租约归还前恢复，不能等到父作用域的清理回调。
                    if (visual.disposed) return restore();
                    if (this.owner.disposed) return;
                    last = asset as T | null;
                    if (slotTarget[field] !== last) slotTarget[field] = last;
                },
            },
            target,
            cache,
        );
        visual.onDispose(restore);
        this.observe(source, (key) => slot.bind(key, visual));
    }

    private bindScalar(source: BindingSource<number>, render: (value: number) => void, options?: MotionOptions): void {
        let current: number | undefined;
        let animation: MotionHandle | undefined;
        const apply = (value: number) => {
            current = value;
            render(value);
        };
        this.observe(source, (next) => {
            animation?.dispose();
            if (current === undefined || !options) apply(next);
            else animation = this.motion.tween(current, next, apply, options);
        });
    }

    private observe<T>(source: BindingSource<T>, write: (value: T) => void): void {
        let initialized = false;
        let previous: T;
        effect(() => {
            // 后登记的清理可能先重置信号，数据源本身也可能同步关闭窗口。
            if (this.owner.disposed || this.visualOwner.disposed) return;
            const value = source();
            if (this.owner.disposed || this.visualOwner.disposed || (initialized && Object.is(previous, value))) return;
            untracked(() => write(value));
            previous = value;
            initialized = true;
        }, this.owner);
    }
}

function clampProgress(value: number): number {
    return value > 0 ? Math.min(value, 1) : 0;
}

function writeText(target: LabelTarget, text: string): void {
    if (target.string !== text) target.string = text;
}
