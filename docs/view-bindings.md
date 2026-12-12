# 视图绑定与可取消动效

在继承生成绑定类的视图里，直接把 ViewModel 的只读信号交给 `this.bindText` 等方法。需要格式化、拼接或组合多个信号时传同步函数。绑定会立即显示一次，此后只在所读取的信号变化时重新求值。宿主属性读写和动画回调不会额外收集信号依赖。

## 从一个按钮开始

下例放在视图的 `onBind(session, deps)` 内。字段由 Prefab 的 `lbl_title`、`btn_apply`、`progress_load` 等节点生成。具体字段取决于自己的 Prefab。

```ts
const { vm, assets } = deps;
this.bindText(this.lblTitle, vm.title);
this.bindText(this.lblCount, () => `${vm.count()} / ${vm.limit()}`);
this.bindEnabled(this.btnApply, vm.canApply);
this.bindVisible(this.nodeBadge, () => vm.count() > 0);
this.bindSelected(this.toggleAuto, vm.auto);
this.bindSprite(this.sprIcon, vm.iconKey, assets);
this.bindProgress(this.progressLoad, vm.fraction, { durationMs: 150 });
this.bindNumber(this.lblScore, vm.score, { durationMs: 200 });
this.bindPress(this.btnApply);
this.bindClick(this.btnApply, () => vm.apply());
```

`vm.iconKey` 在这里是 `ReadonlySignal<AssetKey<'SpriteFrame'> | null>`。如果模型只持有配置里的图标 ID，可以在视图中写 `this.bindSprite(this.sprIcon, () => iconFor(vm.iconId()), assets)`，保持 ViewModel 无引擎依赖。视图中静态内容只需直接赋值一次。

## 常用绑定

| 方法           | 目标                 | 数据与行为                                                                        |
| -------------- | -------------------- | --------------------------------------------------------------------------------- |
| `bindText`     | Label、RichText      | 字符串或数字。最终文本相同则跳过                                                  |
| `bindNumber`   | Label、RichText      | 数字。初值立即显示，随后默认用 220 毫秒滚动并四舍五入。可传 `format` 处理插值     |
| `bindEnabled`  | Button 及其子类      | 布尔值。写入 `interactable`                                                       |
| `bindVisible`  | Node                 | 布尔值。写入 `active`                                                             |
| `bindSelected` | Toggle               | 布尔值。通过 `setIsCheckedWithoutNotify` 更新，避免再次触发操作事件               |
| `bindColor`    | Sprite、Label        | 在视图中选择 Color，按 RGBA 分量去重                                              |
| `bindProgress` | ProgressBar          | 数值限制在 0 到 1。默认直接更新，提供动效选项后从当前显示值平滑变化               |
| `bindList`     | VirtualListHandle<T> | 传只读数组，当引用改变时调用 `setItems` 并保留滚动位置                            |
| `bindSprite`   | Sprite               | 传精灵帧资源键和缓存。命中缓存时同步显示，冷加载等待期间或传入 null 时清空        |
| `bindClick`    | Button               | 点击回调。输入锁定或按钮不可交互时忽略                                            |
| `bindPress`    | Button               | 按压反馈。松手、取消、节点失活或关闭时复原。已配置 Creator SCALE 过渡时沿用原过渡 |

列表用 `this.bindList(list, vm.rows)`，其中 `list` 由 `VirtualListEngine.mount` 创建并交给合适的作用域管理。更换列表数据时提供新数组。如果已有高频单行增量更新，直接用 `list.updateItem(index, row)`。同一个控件的同一属性应由一个绑定负责。

## 作用域与窗口缓存

- **普通组件**在 `ForgeComponent.onReady` 中绑定，监听、补间和租约随组件的 `scope` 清理。
- **窗口**在每次 `ForgeView.onBind` 中绑定。关闭时 `session.scope` 停止订阅、点击和动效，缓存窗口再次打开会获得新的绑定器。
- **精灵**使用 `SpriteSlotBinder` 管理请求和租约。快速换图会忽略旧请求。退场期间保留当前画面并忽略迟到结果。释放 `session.visualScope` 时先恢复仍有效的原图，再归还租约。如果其他代码已替换图像，清理时会保留它。

可复用列表项应使用该次槽位绑定的作用域构建 `new ViewBindings(slotScope)`。归还槽位前释放这个作用域，就能停止旧数据更新。直接构造的绑定器没有默认帧驱动，静态绑定即可工作，动画可手动推进或通过构造函数第三个参数接入帧订阅器。

## 画质、速度与按压反馈

每个视图共享一个 `this.motion`。只在有动画且时间倍率大于零时订阅帧事件。时间单位均为毫秒。以下示例假定已注入画质管理器、音频引擎和项目的用户偏好信号。

```ts
this.motion.bindPolicy(() => ({
    qualityTier: quality.tier(),
    reducedMotion: settings.reduceMotion(),
}));
this.bindPress(this.btnApply, {
    scale: 0.95,
    durationMs: 80,
    playSound: () => audio.sfx(clickClip, { owner: session.scope }),
    vibrate: () => quality.vibrateShort('light'),
});
```

使用这段按压配置时，替换前例的 `bindPress`。声音和触觉由宿主提供，按用户偏好和平台授权接入。按下回调只处理反馈，业务动作留在 `bindClick`。避免同时从其他动效修改同一按钮节点的缩放。

```ts
this.motion.setPolicy({ timeScale: 0.5 });
const reveal = this.motion.stagger(cards, 40, (card) => {
    card.active = true;
});
const slide = this.motion.tween(0, 120, (x) => marker.setPosition(x, 0, 0), { durationMs: 160 });
```

错峰展示会立即处理首项，跨帧时按顺序补齐。把时间倍率设为 0 会暂停。画质为 `low` 或开启减少动态效果时，新建和在途动画都会立即完成。调用 `reveal.finish()` 可跳过等待，`slide.dispose()` 会停在当前值。窗口关闭时所有未完成任务自动取消。奖励结算应在业务层完成，动画只展示结果。

## 纯 Node 验证

```ts
import { Scope, signal } from '@forge/core';
import { ViewBindings } from '@forge/runtime';

const owner = new Scope('sample');
const ui = new ViewBindings(owner);
const score = signal(0);
const label = { string: '' };
ui.bindNumber(label, score, { durationMs: 100, ease: (t) => t });
score.set(10);
ui.motion.step(50); // label.string 为 "5"
owner.dispose();
```

执行 `node --import ./tools/forge/register-tests.mjs --test tests/declarative-ui.test.ts` 可验证重复写入、换图租约、关闭、降级和动画取消。
