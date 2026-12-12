import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineAssetKey, type AssetKey, type AssetKind, type AssetTypeMap } from '@forge/contracts';
import { batch, effect, Scope } from '@forge/core';
import { Localization, type MessageTable } from '@forge/kits/localization';
import { Theme, type ThemeTokens } from '@forge/kits/theme';
import { AssetCache, ViewBindings } from '@forge/runtime';

function languages() {
    return new Localization({
        fallback: 'en',
        messages: {
            en: { title: 'Ready', greet: '{name} and {name}', items: { one: 'One item', other: '{count} items' } },
            zh: { title: '准备', greet: '你好，{name}', items: '共 {count} 项' },
            'zh-Hant': { title: '準備' },
            ru: {
                items: {
                    one: '{count} предмет',
                    few: '{count} предмета',
                    many: '{count} предметов',
                    other: '{count} предмета',
                },
            },
        },
    });
}

test('resolves language per key and uses the winning dictionary for plurals and active region for numbers', () => {
    const i18n = languages();
    assert.equal(i18n.t('items', { count: 1 }), 'One item');
    assert.equal(i18n.t('greet', { name: '$&' }), '$& and $&');
    i18n.use('zh_Hant_TW');
    assert.equal(i18n.locale(), 'zh-Hant-TW');
    assert.equal(i18n.t('title'), '準備');
    assert.equal(i18n.t('items', { count: 3 }), '共 3 项');
    assert.equal(i18n.select({ en: 'default', zh: 'language', 'zh-Hant': 'script' }), 'script');
    i18n.use('ru-RU');
    assert.equal(i18n.t('items', { count: 2 }), '2 предмета');
    assert.equal(i18n.t('items', { count: 5 }), '5 предметов');
    i18n.use('fr-FR');
    assert.equal(i18n.t('items', { count: 0 }), '0 items');
    assert.equal(i18n.t('items', { count: 2500 }), new Intl.NumberFormat('fr-FR').format(2500) + ' items');
    assert.equal(
        i18n.number(0.125, { style: 'percent' }),
        new Intl.NumberFormat('fr-FR', { style: 'percent' }).format(0.125),
    );
    const options = { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' } as const;
    assert.equal(i18n.date(0, options), new Intl.DateTimeFormat('fr-FR', options).format(0));
    assert.equal(i18n.select({ en: 'default', zh: 'language' }), 'default');
    // @ts-expect-error 选择本地化资源需要提供回退语言。
    assert.throws(() => i18n.select({ zh: 'missing default' }), /FORGE_LOCALE_MISSING/);
    assert.throws(() => i18n.use('bad!'), /FORGE_LOCALE_INVALID/);
    assert.equal(i18n.locale(), 'fr-FR');
});

test('selects localized assets using the same normalized tags and fallback order as text', () => {
    const i18n = new Localization({
        fallback: 'en_US',
        locale: 'zh_CN',
        messages: {
            en_US: { title: 'English' },
            zh: { title: 'Chinese' },
            zh_CN: { title: 'Simplified' },
            'zh-Hant': { title: 'Traditional' },
        },
    });
    const assets = { en_US: 'English', zh: 'Chinese', zh_CN: 'Simplified', ZH_hant: 'Traditional' };
    for (const locale of ['zh_CN', 'zh-Hant-TW', 'zh-SG', 'fr']) {
        i18n.use(locale);
        assert.equal(i18n.select(assets), i18n.t('title'));
    }
    i18n.use('pt-BR');
    assert.equal(i18n.select({ en_US: 'fallback', pt: 'language', pt_br: 'region' }), 'region');
    assert.throws(() => i18n.select({ en_US: 'a', 'en-US': 'b' }), /FORGE_LOCALE_DUPLICATE/);
});

test('reports broken translations once and rejects malformed defaults or ambiguous locale names', () => {
    const i18n = new Localization({
        fallback: 'en',
        locale: 'de',
        messages: {
            en: { title: 'Ready', greet: 'Hi {name}', cancel: 'Cancel', empty: 'None' },
            de: { title: ' ', greet: 'Hallo {player}', cancel: '{missing', extra: 'Öffnen' },
        },
    });
    assert.deepEqual(i18n.issues, [
        { locale: 'de', key: 'title', reason: 'invalid' },
        { locale: 'de', key: 'greet', reason: 'parameters' },
        { locale: 'de', key: 'cancel', reason: 'invalid' },
        { locale: 'de', key: 'extra', reason: 'extra' },
        { locale: 'de', key: 'empty', reason: 'missing' },
    ]);
    assert.equal(i18n.t('greet', { name: 'Bo' }), 'Hi Bo');
    assert.equal(i18n.t('cancel'), 'Cancel');
    assert.equal(i18n.t('title'), 'Ready');
    assert.equal(i18n.t('empty'), 'None');
    const invalid = { items: { one: '1' } } as unknown as MessageTable;
    assert.throws(() => new Localization({ fallback: 'en', messages: { en: invalid } }), /FORGE_LOCALE_MESSAGE/);
    assert.throws(
        () => new Localization({ fallback: 'en', messages: { en: {}, en_us: {}, 'en-US': {} } }),
        /FORGE_LOCALE_DUPLICATE/,
    );
    // @ts-expect-error 仅允许默认语言中声明的键。
    assert.throws(() => i18n.t('extra'), /FORGE_LOCALE_KEY/);
    // @ts-expect-error 默认语言模板中的必填参数不能省略。
    assert.throws(() => i18n.t('greet'), /FORGE_LOCALE_ARGUMENT/);
    // @ts-expect-error 复数计数必须为数字。
    assert.throws(() => languages().t('items', { count: '2' }), /FORGE_LOCALE_ARGUMENT/);
});

test('handles plural translations of a single count template and host-specific formatters', () => {
    const i18n = new Localization({
        fallback: 'zh',
        locale: 'en-US',
        messages: {
            zh: { items: '{count} 个' },
            en: { items: { one: '{count} unit', other: '{count} units' } },
        },
        formatters: {
            plural: (tag, n) => (tag === 'en' && n === 1 ? 'one' : 'other'),
            number: (tag, n) => tag + '/' + n,
            date: (tag, ms) => tag + '/' + ms,
        },
    });
    assert.deepEqual(i18n.issues, []);
    assert.equal(i18n.t('items', { count: 1 }), 'en-US/1 unit');
    assert.equal(i18n.date(100), 'en-US/100');
});

test('works in hosts without Intl, with a predictable minimal fallback', () => {
    const previous = globalThis.Intl;
    try {
        Object.defineProperty(globalThis, 'Intl', { value: undefined, configurable: true });
        const i18n = languages();
        assert.equal(i18n.t('items', { count: 1 }), 'One item');
        assert.equal(i18n.number(1234.5), '1234.5');
        assert.equal(i18n.date(0), '1970-01-01T00:00:00.000Z');
        i18n.use('zh_CN');
        assert.equal(i18n.locale(), 'zh-CN');
        assert.equal(i18n.t('items', { count: 1 }), '共 1 项');
        i18n.use('zh_hant_tw');
        assert.equal(i18n.t('title'), '準備');
        assert.equal(i18n.select({ en: 'fallback', zh_HANT: 'traditional' }), 'traditional');
    } finally {
        Object.defineProperty(globalThis, 'Intl', { value: previous, configurable: true });
    }
});

const latin = defineAssetKey('latin', 'art', 'latin', 'Font');
const han = defineAssetKey('han', 'art', 'han', 'Font');
const dayIcon = defineAssetKey('day', 'art', 'day', 'SpriteFrame');
const nightIcon = defineAssetKey('night', 'art', 'night', 'SpriteFrame');
const press = defineAssetKey('press', 'art', 'press', 'AudioClip');
const themes = {
    day: { typeface: latin, logo: dayIcon, tap: press, title: { size: 22, bold: true, color: '#333' } },
    night: { typeface: han, logo: nightIcon, title: { size: 24, bold: false, color: '#ccc' } },
} as const;

test('infers exact resource kinds and style fields, with explicit fallback for missing or invalid tokens', () => {
    const theme = new Theme({ fallback: 'day', themes });
    assert.deepEqual(theme.issues, [{ theme: 'night', key: 'tap', reason: 'missing' }]);
    theme.use('night');
    const audio: AssetKey<'AudioClip'> = theme.get('tap');
    assert.equal(audio, press);
    assert.equal(theme.get('title').size, 24);
    // @ts-expect-error 切换的主题需要已声明。
    assert.throws(() => theme.use('extra'), /FORGE_THEME_MISSING/);
    // @ts-expect-error 默认主题决定可读取的键。
    assert.throws(() => theme.get('missing'), /FORGE_THEME_KEY/);
    const dynamic: Record<string, ThemeTokens> = {
        base: { typeface: latin, title: { size: 22 } },
        alternate: { typeface: dayIcon, title: { size: 'big' }, extra: '?' },
    };
    const checked = new Theme({ fallback: 'base', initial: 'alternate', themes: dynamic });
    assert.deepEqual(
        checked.issues.map((issue) => [issue.key, issue.reason]),
        [
            ['extra', 'extra'],
            ['typeface', 'incompatible'],
            ['title', 'incompatible'],
        ],
    );
    assert.equal(checked.get('typeface'), latin);
    assert.deepEqual(checked.get('title'), { size: 22 });
    // @ts-expect-error 默认字体不能换成精灵帧。
    const mismatch = new Theme({ fallback: 'base', themes: { base: { key: latin }, override: { key: dayIcon } } });
    assert.equal(mismatch.issues[0].reason, 'incompatible');
});

test('scope-bound text, styles, localized fonts and sprite frames update together and restore leased assets on exit', async () => {
    const cache = new AssetCache({
        async load<K extends AssetKind>(key: { id: string }) {
            return { asset: key.id as unknown as AssetTypeMap[K], byteSize: 10 };
        },
        release() {},
    });
    const visual = new Scope('visual');
    const owner = visual.child('interaction');
    await cache.preload([dayIcon, nightIcon, latin, han], owner);
    const i18n = languages();
    const theme = new Theme({ fallback: 'day', themes });
    const ui = new ViewBindings(owner, visual);
    const label = { name: 'title', font: 'original' as string | null, string: '', size: 0 };
    const logo = { name: 'image', spriteFrame: null as string | null };
    ui.bindText(label, () => i18n.t('title'));
    ui.bindSprite(logo, () => theme.get('logo'), cache);
    ui.bindFont(label, () => i18n.select({ en: theme.get('typeface'), zh: han }), cache);
    let writes = 0;
    effect(() => {
        label.size = theme.get('title').size;
        writes++;
    }, owner);
    assert.deepEqual([label.string, label.font, logo.spriteFrame, label.size], ['Ready', 'latin', 'day', 22]);
    i18n.use('zh-CN');
    assert.equal(label.font, 'han');
    batch(() => {
        i18n.use('en');
        theme.use('night');
    });
    theme.use('night');
    assert.equal(writes, 2);
    assert.deepEqual([label.string, label.font, logo.spriteFrame, label.size], ['Ready', 'han', 'night', 24]);
    owner.dispose();
    i18n.use('zh-CN');
    theme.use('day');
    assert.equal(cache.inspect().activeLeaseCount, 2);
    assert.deepEqual([label.string, label.font, logo.spriteFrame, label.size], ['Ready', 'han', 'night', 24]);
    visual.dispose();
    assert.deepEqual([label.font, logo.spriteFrame], ['original', null]);
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});

test('ignores a late font after a warm replacement and leaves external changes untouched', async () => {
    let resolveFont!: () => void;
    const blocker = new Promise<void>((resolve) => {
        resolveFont = resolve;
    });
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
        start = resolve;
    });
    const cache = new AssetCache({
        async load<K extends AssetKind>(key: { id: string }) {
            if (key.id === latin.id) {
                start();
                await blocker;
            }
            return { asset: key.id as unknown as AssetTypeMap[K], byteSize: 10 };
        },
        release() {},
    });
    const owner = new Scope();
    await cache.preload([han], owner);
    const theme = new Theme({ fallback: 'day', themes });
    const label = { name: 'title', font: 'original' as string | null };
    new ViewBindings(owner).bindFont(label, () => theme.get('typeface'), cache);
    await started;
    assert.equal(label.font, null);
    theme.use('night');
    assert.equal(label.font, 'han');
    resolveFont();
    await cache.whenIdle();
    assert.equal(label.font, 'han');
    label.font = 'external';
    owner.dispose();
    assert.equal(label.font, 'external');
    assert.equal(cache.inspect().activeLeaseCount, 0);
    cache.dispose();
});
