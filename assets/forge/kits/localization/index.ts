import type { ReadonlySignal } from '../../contracts';
import { ForgeError, forgeInvariant } from '../../core/errors.ts';
import { computed, signal } from '../../core/signals.ts';

/** 基数复数类别。没有精确匹配的类别时使用 other。 */
export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
export type PluralMessage = Readonly<Partial<Record<PluralCategory, string>> & { other: string }>;
export type LocalizedMessage = string | PluralMessage;
export type MessageTable = Readonly<Record<string, LocalizedMessage>>;
type Values = Readonly<Record<string, string | number>>;
type Slots<S> = S extends `${string}{${infer Name}}${infer Tail}` ? Name | Slots<Tail> : never;
type TextOf<M> = M extends string ? M : M[keyof M];
type Names<M> = Slots<TextOf<M>> | (M extends PluralMessage ? 'count' : never);

/** 从默认语言模板提取需要的参数，复数模板始终需要数值 count。 */
export type MessageArgs<M extends LocalizedMessage> =
    string extends TextOf<M>
        ? [values?: Values]
        : [Names<M>] extends [never]
          ? []
          : [values: { [N in Names<M>]: N extends 'count' ? number : string | number }];

export interface TranslationIssue {
    readonly locale: string;
    readonly key: string;
    readonly reason: 'missing' | 'extra' | 'invalid' | 'parameters';
}

/** 没有完整 Intl 的宿主可以提供与发行语言匹配的规则。 */
export interface LocaleFormatters {
    readonly plural?: (locale: string, count: number) => PluralCategory;
    readonly number?: (locale: string, value: number, options?: Intl.NumberFormatOptions) => string;
    readonly date?: (locale: string, epochMs: number, options?: Intl.DateTimeFormatOptions) => string;
}

const slot = /\{([A-Za-z_][A-Za-z_0-9]*)\}/g;
const categories = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function parameters(message: LocalizedMessage): string | undefined {
    const names = new Set<string>();
    const plural = typeof message !== 'string';
    if (plural) {
        if (
            !message ||
            typeof message !== 'object' ||
            !owns(message, 'other') ||
            Object.keys(message).some((key) => !categories.has(key))
        )
            return;
        names.add('count');
    }
    const templates = plural ? Object.values(message) : [message];
    for (const text of templates) {
        if (typeof text !== 'string' || !text.trim() || /[{}]/.test(text.replace(slot, ''))) return;
        for (const match of text.matchAll(slot)) names.add(match[1]);
    }
    return [...names].sort().join(',');
}

function localeTag(input: string): string {
    const tag = input.replace(/_/g, '-');
    try {
        if (typeof Intl !== 'undefined' && Intl.getCanonicalLocales) return Intl.getCanonicalLocales(tag)[0];
    } catch {
        throw new ForgeError('FORGE_LOCALE_INVALID', 'Invalid locale ' + input);
    }
    forgeInvariant(/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(tag), 'FORGE_LOCALE_INVALID', 'Invalid locale ' + input);
    const parts = tag.toLowerCase().split('-');
    let region = 1;
    const script = parts[1];
    if (script?.length === 4) {
        parts[1] = script[0].toUpperCase() + script.slice(1);
        region++;
    }
    if (parts[region]?.length === 2) parts[region] = parts[region].toUpperCase();
    return parts.join('-');
}

function fallbackChain(tag: string, fallback: string) {
    const tags = [tag];
    while (tag.includes('-')) {
        tag = tag.slice(0, tag.lastIndexOf('-'));
        tags.push(tag);
    }
    if (!tags.includes(fallback)) tags.push(fallback);
    return tags;
}

// 每个实例独立缓存，调用方传入新的选项对象时也能复用相同的格式化器。
function cached<T>(create: (locale: string, options?: T) => { format(value: number): string }) {
    const cache = new Map<string, { format(value: number): string }>();
    return (locale: string, value: number, options?: T) => {
        const key = options ? locale + JSON.stringify(options) : locale;
        let formatter = cache.get(key);
        if (!formatter) {
            formatter = create(locale, options);
            if (cache.size === 16) cache.delete(cache.keys().next().value!);
            cache.set(key, formatter);
        }
        return formatter.format(value);
    };
}

/** 语言信号和回退链由实例持有。t、select、number、date 均可直接在响应式绑定内读取。 */
export class Localization<
    const Catalogs extends Readonly<Record<string, MessageTable>>,
    const Fallback extends keyof Catalogs & string,
> {
    private readonly selected;
    private readonly chain;
    private readonly tables = new Map<string, Map<string, LocalizedMessage>>();
    private readonly resourceKeys = new WeakMap<object, Map<string, string>>();
    private readonly pluralRules = new Map<string, Intl.PluralRules>();
    private readonly fallback: Fallback;
    private readonly formatters: LocaleFormatters;
    private readonly numbers = cached<Intl.NumberFormatOptions>(
        (locale, options) => new Intl.NumberFormat(locale, options),
    );
    private readonly dates = cached<Intl.DateTimeFormatOptions>(
        (locale, options) => new Intl.DateTimeFormat(locale, options),
    );

    /** 当前设备或玩家指定的语言标签，即使当前文案来自回退语言也保留地区信息。 */
    readonly locale: ReadonlySignal<string>;
    /** 导入词表时一次性报告缺项、多项、占位符不一致和不合法的翻译。 */
    readonly issues: readonly TranslationIssue[];

    constructor(options: {
        readonly messages: Catalogs;
        readonly fallback: Fallback;
        readonly locale?: string;
        readonly formatters?: LocaleFormatters;
    }) {
        const { messages, fallback } = options;
        forgeInvariant(owns(messages, fallback), 'FORGE_LOCALE_MISSING', 'Missing fallback locale ' + fallback);
        const base = messages[fallback];
        const expected = new Map<string, string>();
        for (const [key, message] of Object.entries(base)) {
            const params = parameters(message);
            forgeInvariant(params !== undefined, 'FORGE_LOCALE_MESSAGE', 'Invalid fallback message ' + key);
            expected.set(key, params);
        }
        const issues: TranslationIssue[] = [];
        for (const [locale, table] of Object.entries(messages)) {
            const tag = localeTag(locale);
            forgeInvariant(!this.tables.has(tag), 'FORGE_LOCALE_DUPLICATE', 'Duplicate locale ' + locale);
            const available = new Map<string, LocalizedMessage>();
            for (const [key, message] of Object.entries(table)) {
                if (locale === fallback) {
                    available.set(key, message);
                    continue;
                }
                const params = parameters(message);
                if (!expected.has(key)) issues.push({ locale, key, reason: 'extra' });
                else if (params === undefined) issues.push({ locale, key, reason: 'invalid' });
                else if (params !== expected.get(key)) issues.push({ locale, key, reason: 'parameters' });
                else available.set(key, message);
            }
            for (const key of expected.keys()) if (!owns(table, key)) issues.push({ locale, key, reason: 'missing' });
            this.tables.set(tag, available);
        }
        this.issues = issues;
        this.formatters = options.formatters ?? {};
        this.fallback = fallback;
        const baseTag = localeTag(fallback);
        this.selected = signal(localeTag(options.locale ?? fallback));
        this.locale = this.selected;
        this.chain = computed(() => fallbackChain(this.selected(), baseTag));
    }

    /** 切换语言。支持 en_US 等宿主输入和未单独配置词表的地区标签。 */
    use(locale: string): void {
        this.selected.set(localeTag(locale));
    }

    /** 按与词表相同的语言标签和回退顺序选择资源。调用方须提供默认语言的值。 */
    select<T>(values: Readonly<Record<Fallback, T> & Record<string, T>>): T {
        let keys = this.resourceKeys.get(values);
        if (!keys) {
            // 仅缓存只读映射的标签索引，按需读取命中项，保留资源 getter 的响应式依赖。
            keys = new Map();
            for (const name of Object.keys(values)) {
                const tag = this.tables.has(name) ? name : localeTag(name);
                forgeInvariant(!keys.has(tag), 'FORGE_LOCALE_DUPLICATE', 'Duplicate locale ' + name);
                keys.set(tag, name);
            }
            this.resourceKeys.set(values, keys);
        }
        for (const tag of this.chain()) {
            const name = keys.get(tag);
            if (name !== undefined) return values[name];
        }
        throw new ForgeError('FORGE_LOCALE_MISSING', 'Missing fallback value for ' + this.fallback);
    }

    /** 按命中的词表语言选复数规则，数字按玩家设置的地区格式化。 */
    t<Key extends keyof Catalogs[Fallback] & string>(key: Key, ...args: MessageArgs<Catalogs[Fallback][Key]>): string {
        const values: Values = args[0] ?? {};
        for (const tag of this.chain()) {
            const message = this.tables.get(tag)?.get(key);
            if (message === undefined) continue;
            let text: string;
            if (typeof message === 'string') text = message;
            else {
                const count = values.count;
                forgeInvariant(
                    typeof count === 'number' && Number.isFinite(count),
                    'FORGE_LOCALE_ARGUMENT',
                    'Expected numeric count for ' + key,
                );
                text = message[this.plural(tag, count)] ?? message.other;
            }
            if (!text.includes('{')) return text;
            return text.replace(slot, (_, name: string) => {
                forgeInvariant(owns(values, name), 'FORGE_LOCALE_ARGUMENT', 'Missing ' + name + ' for ' + key);
                const value = values[name];
                return typeof value === 'number' ? this.number(value) : value;
            });
        }
        throw new ForgeError('FORGE_LOCALE_KEY', 'Unknown localization key ' + key);
    }

    /** 按当前地区格式化数字、百分比或货币。 */
    number(value: number, options?: Intl.NumberFormatOptions): string {
        const locale = this.locale();
        if (this.formatters.number) return this.formatters.number(locale, value, options);
        return typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function'
            ? this.numbers(locale, value, options)
            : String(value);
    }

    /** 传入 UTC 毫秒时间戳。跨时区活动可通过 options.timeZone 显式指定显示时区。 */
    date(epochMs: number, options?: Intl.DateTimeFormatOptions): string {
        const locale = this.locale();
        if (this.formatters.date) return this.formatters.date(locale, epochMs, options);
        return typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
            ? this.dates(locale, epochMs, options)
            : new Date(epochMs).toISOString();
    }

    private plural(locale: string, count: number): PluralCategory {
        if (this.formatters.plural) return this.formatters.plural(locale, count);
        if (typeof Intl === 'undefined' || !Intl.PluralRules)
            return /^en(?:-|$)/.test(locale) && Math.abs(count) === 1 ? 'one' : 'other';
        let rule = this.pluralRules.get(locale);
        if (!rule) {
            rule = new Intl.PluralRules(locale);
            this.pluralRules.set(locale, rule);
        }
        return rule.select(count);
    }
}
