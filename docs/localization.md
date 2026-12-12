# 多语言、主题与视图绑定

`@forge/kits/localization` 和 `@forge/kits/theme` 都只依赖 Forge 契约和信号。每个应用或独立预览创建自己的实例，通过构造参数注入。玩家偏好由项目自己的 Store 保存，切换语言或主题不会重开窗口。

## 从默认语言推导键和参数

下面的内联对象演示词表形状。业务表仍走 Luban，切片加载后可将对应行投影成同样的对象。保留字面量类型时，编辑器能提示键和占位符。动态词表可以显式使用 `MessageTable`，导入时检查翻译，读取时检查参数。

```ts
import { Localization } from '@forge/kits/localization';

const text = new Localization({
    fallback: 'zh',
    locale: 'en-US',
    messages: {
        zh: { hello: '你好，{name}', left: '剩余 {count} 天' },
        en: { hello: 'Hello, {name}', left: { one: 'One day left', other: '{count} days left' } },
    },
});

text.t('hello', { name: 'Mia' });
text.t('left', { count: 1 }); // One day left
text.use('zh-Hant-TW');
text.t('left', { count: 2 }); // 剩余 2 天
text.number(0.8, { style: 'percent' });
text.date(0, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
```

- `text.locale()` 返回玩家选择的地区标签。词条逐键回退，例如 `zh-Hant-TW → zh-Hant → zh → 默认语言`。设备传入的 `en_US` 会规范成 `en-US`。无效标签在改变状态前抛出 `FORGE_LOCALE_INVALID`。
- `text.select` 的图片和字体映射沿用词表的标签规范和回退顺序。例如设备语言为 `zh-CN` 时，`text.select({ zh: regular, zh_CN: han })` 优先选用 `han`。同一映射内请勿重复声明等价标签，例如 `zh_CN` 和 `zh-CN`。框架会按映射对象缓存标签索引，需要增删语言时传入新对象。
- 占位符使用 `{name}`，名称由英文字母、数字和下划线组成，首位不能是数字。花括号保留给占位符。文本只替换一次，插入的内容不会再次当成模板展开。插入用户输入时使用普通 Label。富文本的标签转义由显示层处理。
- 复数按实际命中的语言选择 `zero / one / two / few / many / other`，必须提供 `other` 和数值参数 `count`。不同语言可使用不同分支，所有分支合并后的参数名应与默认语言一致。
- 数字按当前地区格式化。日期参数是 UTC 毫秒时间戳，默认使用设备时区。数字与日期格式化器分别缓存最近创建的 16 组配置。缺少相应 `Intl` 能力时，内置逻辑保留普通数字、ISO 日期、英语单数和通用 `other`。需要完整规则的小游戏可传 `formatters.number`、`formatters.date` 和 `formatters.plural`，函数首参都是语言标签。

## 主题同时管理资源与样式

把精灵帧、字体、音效定义为共享契约中的 `AssetKey`。下例中的 `dayLogo`、`nightLogo` 是精灵帧键，`regular`、`display`、`han` 是字体键，`tap` 是音效键。套件只选择键，资源获取仍走同一个缓存。

```ts
import { Theme } from '@forge/kits/theme';

const theme = new Theme({
    fallback: 'day',
    themes: {
        day: { logo: dayLogo, typeface: regular, tap, heading: { size: 22, bold: false } },
        night: { logo: nightLogo, typeface: display, tap, heading: { size: 24, bold: true } },
    },
});

theme.use('night');
theme.current(); // night
theme.get('heading').size; // 24
```

默认主题给出可用键和类型。覆盖一个样式对象时要写全其字段。主题可以有意沿用部分默认值，缺失项会出现在 `theme.issues` 中。不兼容的资源种类或样式字段会使整项回退。若使用静态声明，TypeScript 也能提前发现不兼容的覆盖。

## 让已打开的视图跟随切换

以下代码放进生成绑定的视图 `onBind`。从视图上下文取得资源缓存 `assets` 和音频引擎 `audio`，从 `@forge/core` 导入 `effect`。

```ts
this.bindText(this.lblTitle, () => text.t('left', { count: vm.days() }));
this.bindSprite(this.sprLogo, () => theme.get('logo'), assets);
this.bindFont(this.lblTitle, () => text.select({ zh: han, en: theme.get('typeface') }), assets);
this.bindClick(this.btnConfirm, () => {
    audio.sfx(theme.get('tap'));
});
effect(() => {
    const heading = theme.get('heading');
    this.lblTitle.fontSize = heading.size;
    this.lblTitle.isBold = heading.bold;
}, session.scope);
```

`text.select` 同样适用于本地化图片和语音。请使用规范的地区标签并始终提供默认语言的值。一次修改多个偏好可以用 `batch` 包裹多次 `use`。交互作用域结束后停止响应更新，精灵帧和字体的租约保留至退场结束。冷加载期间对应槽位为空，若需要无缝切换可先用 `assets.preload(keys, scope)` 预热。

## 发布前检查

在加载词表和主题的测试里检查 `text.issues` 与 `theme.issues`，按 `locale` 或 `theme`、`key`、`reason` 精确列出允许的回退项。完整翻译和主题可以直接断言两个列表都为空。默认词条格式不合法会在构造时失败。其他语言遇到缺失、无效模板或参数不匹配时，会记录问题并继续查找下一语言。

```sh
node --import ./tools/forge/register-tests.mjs --test tests/localization.test.ts
```
