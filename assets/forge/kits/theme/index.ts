import type { AssetKey, ReadonlySignal } from '../../contracts';
import { forgeInvariant } from '../../core/errors.ts';
import { signal } from '../../core/signals.ts';

/** 主题资源保留精确类型。样式使用基础值或一组命名的基础值，例如字号、颜色与描边宽度。 */
export type ThemeAsset = AssetKey<'SpriteFrame' | 'Font' | 'AudioClip'>;
type StyleValue = string | number | boolean;
export type ThemeValue = ThemeAsset | StyleValue | Readonly<Record<string, StyleValue>>;
export type ThemeTokens = Readonly<Record<string, ThemeValue>>;
type Widen<T> = T extends ThemeAsset
    ? T
    : T extends string
      ? string
      : T extends number
        ? number
        : T extends boolean
          ? boolean
          : { readonly [K in keyof T]: Widen<T[K]> };

/** 主题可覆盖默认主题的任意条目，覆盖资源时类型必须一致，覆盖样式对象时必须提供其必填字段。 */
export type ThemeOverrides<Base extends ThemeTokens> = { readonly [K in keyof Base]?: Widen<Base[K]> };

export interface ThemeIssue {
    readonly theme: string;
    readonly key: string;
    readonly reason: 'missing' | 'extra' | 'incompatible';
}

const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
function isAsset(value: ThemeValue): value is ThemeAsset {
    return (
        typeof value === 'object' &&
        value !== null &&
        owns(value, 'bundle') &&
        owns(value, 'path') &&
        owns(value, 'id') &&
        owns(value, 'type')
    );
}

function compatible(base: ThemeValue, value: ThemeValue): boolean {
    if (typeof base !== typeof value || value === null) return false;
    if (typeof base !== 'object' || typeof value !== 'object') return true;
    if (isAsset(base)) return isAsset(value) && value.type === base.type;
    if (isAsset(value)) return false;
    return Object.keys(base).every((key) => owns(value, key) && typeof value[key] === typeof base[key]);
}

/** 以默认主题为键和类型契约，加载时一次性处理覆盖及回退。切换只写入主题名信号。 */
export class Theme<
    const Themes extends Readonly<Record<string, ThemeTokens>>,
    const Fallback extends keyof Themes & string,
> {
    private readonly selected;
    private readonly palettes = new Map<string, Map<string, ThemeValue>>();

    /** 当前生效的主题名称。 */
    readonly current: ReadonlySignal<keyof Themes & string>;
    /** 可在配表测试中检查。缺失或不兼容的条目使用默认主题的值。 */
    readonly issues: readonly ThemeIssue[];

    constructor(options: {
        readonly fallback: Fallback;
        readonly themes: Themes & Readonly<Record<keyof Themes, ThemeOverrides<Themes[Fallback]>>>;
        readonly initial?: keyof Themes & string;
    }) {
        const { themes, fallback, initial = fallback } = options;
        forgeInvariant(owns(themes, fallback), 'FORGE_THEME_MISSING', 'Missing fallback theme ' + fallback);
        const base = themes[fallback];
        const entries = Object.entries(base);
        const issues: ThemeIssue[] = [];
        for (const [theme, values] of Object.entries(themes)) {
            const palette = new Map<string, ThemeValue>(entries);
            if (theme !== fallback) {
                for (const key of Object.keys(values))
                    if (!owns(base, key)) issues.push({ theme, key, reason: 'extra' });
                for (const [key, value] of entries) {
                    if (!owns(values, key)) issues.push({ theme, key, reason: 'missing' });
                    else if (!compatible(value, values[key])) issues.push({ theme, key, reason: 'incompatible' });
                    else palette.set(key, values[key]);
                }
            }
            this.palettes.set(theme, palette);
        }
        forgeInvariant(this.palettes.has(initial), 'FORGE_THEME_MISSING', 'Unknown theme ' + initial);
        this.issues = issues;
        this.selected = signal<string>(initial);
        this.current = this.selected as ReadonlySignal<keyof Themes & string>;
    }

    /** 原子切换整组样式。重复选择同一主题不会触发绑定。 */
    use(name: keyof Themes & string): void {
        forgeInvariant(this.palettes.has(name), 'FORGE_THEME_MISSING', 'Unknown theme ' + name);
        this.selected.set(name);
    }

    /** 在 bindSprite、bindFont、effect 或点击回调中读取，返回类型从默认主题推导。 */
    get<Key extends keyof Themes[Fallback] & string>(key: Key): Widen<Themes[Fallback][Key]> {
        const value = this.palettes.get(this.current())!.get(key);
        forgeInvariant(value !== undefined, 'FORGE_THEME_KEY', 'Unknown theme key ' + key);
        return value as Widen<Themes[Fallback][Key]>;
    }
}
