import { forgeInvariant } from '../../core/errors.ts';

/** 同一个来源可以同时提供固定加值、加算比例和独立倍率。 */
export interface AttributeModifier {
    readonly flat?: number;
    /** 例如 0.2 为加算 20%。 */
    readonly rate?: number;
    /** 例如 1.2 为独立乘以 1.2。 */
    readonly factor?: number;
}

/** 可直接用于数值详情面板。raw 是应用上下限之前的结果。 */
export interface AttributeBreakdown {
    readonly base: number;
    readonly flat: number;
    readonly rate: number;
    readonly factor: number;
    readonly raw: number;
    readonly value: number;
}

/** 按来源管理一个属性。多次读取复用计算结果，仅在修改基础值或修饰器时失效。 */
export class Attribute<Source extends string | number = string | number> {
    private readonly modifiers = new Map<Source, Required<AttributeModifier>>();
    private readonly min: number;
    private readonly max: number;
    private currentBase: number;
    private cached?: AttributeBreakdown;

    /** 未指定上下限时保留完整数值。舍入方式由使用者在最终消费处选择。 */
    constructor(base: number, bounds: { readonly min?: number; readonly max?: number } = {}) {
        this.min = bounds.min ?? -Infinity;
        this.max = bounds.max ?? Infinity;
        forgeInvariant(
            this.min <= this.max && this.min < Infinity && this.max > -Infinity && Number.isFinite(base),
            'FORGE_ATTRIBUTE_RANGE',
            'Expected a finite base and ordered bounds',
        );
        this.currentBase = base;
    }

    /** 不含任何修饰器的基础值。 */
    get base(): number {
        return this.currentBase;
    }

    set base(value: number) {
        forgeInvariant(Number.isFinite(value), 'FORGE_ATTRIBUTE_RANGE', 'Expected a finite base');
        if (this.currentBase === value) return;
        this.currentBase = value;
        this.cached = undefined;
    }

    /** 同一来源再次设置时替换该来源全部修饰项，默认值分别为 0、0、1。 */
    set(source: Source, { flat = 0, rate = 0, factor = 1 }: AttributeModifier): void {
        forgeInvariant(
            Number.isFinite(flat) && Number.isFinite(rate) && Number.isFinite(factor),
            'FORGE_ATTRIBUTE_MODIFIER',
            'Expected finite modifier values',
        );
        const previous = this.modifiers.get(source);
        if (previous && previous.flat === flat && previous.rate === rate && previous.factor === factor) return;
        this.modifiers.set(source, { flat, rate, factor });
        this.cached = undefined;
    }

    /** 移除一个来源，返回是否发生了变更。 */
    remove(source: Source): boolean {
        if (!this.modifiers.delete(source)) return false;
        this.cached = undefined;
        return true;
    }

    /** 应用上下限后的结果。 */
    get value(): number {
        return this.inspect().value;
    }

    /** 按 (base + Σflat) × (1 + Σrate) × Πfactor 计算，最后应用上下限。 */
    inspect(): AttributeBreakdown {
        if (this.cached) return this.cached;
        let flat = 0;
        let rate = 0;
        let factor = 1;
        for (const modifier of this.modifiers.values()) {
            flat += modifier.flat;
            rate += modifier.rate;
            factor *= modifier.factor;
        }
        const base = this.currentBase;
        const raw = (base + flat) * (1 + rate) * factor;
        forgeInvariant(Number.isFinite(raw), 'FORGE_ATTRIBUTE_OVERFLOW', 'Non-finite attribute result');
        const value = Math.max(this.min, Math.min(this.max, raw));
        this.cached = Object.freeze({ base, flat, rate, factor, raw, value });
        return this.cached;
    }
}
