import {
    _decorator,
    assetManager,
    AssetManager,
    BlockInputEvents,
    Button,
    type Component,
    type Constructor,
    EventMouse,
    EventTouch,
    Game,
    game,
    instantiate,
    isValid,
    js,
    Label,
    Node,
    Prefab,
    ScrollView,
    Sorting2D,
    Sprite,
    SpriteFrame,
    UIOpacity,
    UITransform,
    Widget,
} from 'cc';
import type { ManagedViewInstance, ScopeContract, ViewSessionHandle } from '../contracts';
import { SystemClockDriver } from '../core/clock';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from '../core/errors';
import { onCocosFrame, onceCocosFrame } from './cocos-frame';
import { ForgeComponent } from './forge-component';
import type { NodeHostAdapter } from './node-host';
import { RichTextOrder } from './rich-text-order';
import { playCocosScaleFadeTransition } from './cocos-transition';
export { playCocosScaleFadeTransition } from './cocos-transition';
export { onCocosFrame, onceCocosFrame, type CocosFramePhase } from './cocos-frame';
export { watchCocosViewport } from './cocos-viewport';
export { ForgeComponent } from './forge-component';
export { RichTextOrder } from './rich-text-order';
export { createCocosAssetDriver } from './cocos-assets';
export { createCocosNativeEventBridge, bindCocosAndroidBackKey, createCocosAudioBackend } from './cocos-native';

const { ccclass, property } = _decorator;

const assignedFrames = new WeakMap<ScopeContract, Map<Sprite, { original: SpriteFrame | null; last: SpriteFrame }>>();

/** 将精灵帧赋给 Sprite。owner 结束时，若仍显示本次设置的帧就恢复原帧，原帧失效时清空。 */
export function assignScopedSpriteFrame(owner: ScopeContract, sprite: Sprite, frame: SpriteFrame): void {
    let assigned = assignedFrames.get(owner);
    if (!assigned) {
        assigned = new Map();
        assignedFrames.set(owner, assigned);
        const entries = assigned;
        owner.onDispose(() => {
            for (const [target, { original, last }] of entries) {
                if (isValid(target, true) && target.spriteFrame === last) {
                    target.spriteFrame = original && isValid(original, true) ? original : null;
                }
            }
            entries.clear();
            assignedFrames.delete(owner);
        });
    }
    const previous = assigned.get(sprite);
    if (previous) previous.last = frame;
    else assigned.set(sprite, { original: sprite.spriteFrame, last: frame });
    sprite.spriteFrame = frame;
}

/** 遍历窗口节点并从 baseOrder 起分配绘制顺序，使预制体中的 UI 渲染器按窗口层次显示。 */
export function assignWindowSortingOnce(rootNode: Node, baseOrder: number): void {
    let cursor = 0;
    const visit = (node: Node): void => {
        const sort = node.getComponent(Sorting2D);
        if (sort) {
            sort.sortingOrder = baseOrder + cursor++;
        }
        const richOrder = node.getComponent(RichTextOrder);
        if (richOrder) {
            richOrder.sortingOrder = baseOrder + cursor++;
        }
        const children = node.children;
        for (let i = 0; i < children.length; i++) {
            visit(children[i]);
        }
    };
    visit(rootNode);
}

/** 窗口的 Creator 基类。业务页面继承生成的 Binding，在 onBind 中连接 ViewModel、按钮和本次窗口会话。 */
@ccclass('forge.ForgeView')
export class ForgeView<P = void, R = void, Data = unknown>
    extends ForgeComponent
    implements ManagedViewInstance<P, R, Node, Data>
{
    /** 在预制体中指定执行缩放或淡入淡出的面板。 */
    @property({ type: Node, tooltip: 'Authored node used for transition scale and opacity.' })
    protected forgePanel: Node | null = null;
    /** 在预制体中指定承载内容及安全区布局的容器。 */
    @property({ type: Node, tooltip: 'Container for viewport and safe-area layout.' })
    protected forgeContent: Node | null = null;
    /** 在预制体中指定模态遮罩的父节点，放在动画面板外。 */
    @property({ type: Node, tooltip: 'Parent for the managed modal backdrop, outside the transition panel.' })
    protected forgeMaskHost: Node | null = null;
    /** 当前挂载的窗口会话，可读 params、完成窗口及绑定订阅。 */
    protected session!: ViewSessionHandle<P, R>;
    /** 开启后在指定面板上播放默认弹窗过渡。 */
    protected enableDefaultPopupTransition = false;
    /** 默认过渡时长，单位秒。 */
    protected transitionDurationSec = 0.16;
    private readonly boundNodes = new Map<string, Node>();
    private readonly boundComponents = new Map<Constructor<Component>, Map<string, Component>>();

    /** 供生成的绑定访问器按路径解析节点并缓存。业务代码直接使用绑定字段。 */
    protected resolveBoundNode(path: string): Node {
        if (path === '') return this.node;
        const cached = this.boundNodes.get(path);
        if (cached) return cached;
        const node = this.node.getChildByPath(path);
        forgeInvariant(node, 'FORGE_BINDING_NODE_MISSING', 'Missing bound node at "' + path + '"', { path });
        this.boundNodes.set(path, node);
        return node;
    }

    /** 供生成的绑定访问器解析并缓存对应组件。 */
    protected resolveBoundComponent<T extends Component>(path: string, type: Constructor<T>): T {
        let instances = this.boundComponents.get(type);
        const cached = instances?.get(path);
        if (cached) return cached as T;
        const component = this.resolveBoundNode(path).getComponent(type);
        forgeInvariant(component, 'FORGE_BINDING_COMPONENT_MISSING', 'Missing ' + type.name + ' at "' + path + '"', {
            path,
        });
        if (!instances) {
            instances = new Map();
            this.boundComponents.set(type, instances);
        }
        instances.set(path, component);
        return component;
    }

    /** 由 UI 管理器调用，接收会话与准备数据，再进入子类 onBind。 */
    onMount(session: ViewSessionHandle<P, R>, data: Data): void {
        this.session = session;
        session.scope.onDispose(() => {
            this.boundNodes.clear();
            this.boundComponents.clear();
        });
        if (this.onViewTick !== ForgeView.prototype.onViewTick) {
            const tick = () => {
                if (!session.scope.disposed && isValid(this.node, true) && this.node.activeInHierarchy) {
                    this.onViewTick(Math.min(game.deltaTime, 0.05), session);
                }
            };
            onCocosFrame('update', tick, session.scope);
        }
        assertSyncFunction(this.onBind, 'ForgeView.onBind');
        assertSyncValue(this.onBind(session, data), 'ForgeView.onBind');
    }

    /** 每次打开时在这里绑定界面，数据来自视图声明的 prepare。 */
    protected onBind(_session: ViewSessionHandle<P, R>, _data: Data): void {
        /* Overridden by concrete Page / Popup / Overlay classes */
    }

    /** 把按钮点击绑定到当前会话，关闭时自动解除，输入锁定时忽略。 */
    protected bindClick(button: Button, handler: () => void): void {
        const session = this.session;
        const click = () => {
            if (!session.isInputLocked()) handler();
        };
        button.node.on(Button.EventType.CLICK, click);
        session.scope.onDispose(() => {
            if (button.node.isValid) button.node.off(Button.EventType.CLICK, click);
        });
    }

    /** 可选的逐帧更新钩子，dt 单位为秒，调用随交互会话结束。 */
    protected onViewTick(_dt: number, _session: ViewSessionHandle<P, R>): void {
        /* Optional per-frame tick automatically disposed with `session.scope` */
    }

    /** 页面被覆盖时调用，子类可暂停表现。 */
    onSuspend(): void {
        /* Optional hook when covered by another Page */
    }

    /** 页面重新露出时调用，子类可恢复表现。 */
    onResume(): void {
        /* Optional hook when uncovered */
    }

    /** 返回本次过渡应作用的面板，未启用默认过渡时返回 null。 */
    protected resolveTransitionPanelNode(): Node | null {
        return this.enableDefaultPopupTransition ? this.forgePanel : null;
    }

    /** 用传入的过渡作用域播放入场效果。 */
    playEnterTransition(transitionScope: ScopeContract): Promise<void> | void {
        const panel = this.resolveTransitionPanelNode();
        if (!panel) return;
        return playCocosScaleFadeTransition(panel, 'enter', this.transitionDurationSec, transitionScope, this.node);
    }

    /** 用传入的过渡作用域播放退场效果。 */
    playExitTransition(transitionScope: ScopeContract): Promise<void> | void {
        const panel = this.resolveTransitionPanelNode();
        if (!panel) return;
        return playCocosScaleFadeTransition(
            panel,
            'exit',
            this.transitionDurationSec * 0.85,
            transitionScope,
            this.node,
        );
    }
}

/** 为窗口描述生成 createView。从实际预制体实例取得指定类型的根视图组件。 */
export function createCocosPrefabViewFactory<P, R, TView extends ForgeView<P, R>>(
    viewCtor: Constructor<TView>,
    options?: {
        readonly popupTransition?: boolean;
        readonly sortingBaseOrder?: number;
        readonly onCreated?: (view: TView) => void;
    },
): (prefabAsset: unknown) => TView {
    return (prefabAsset: unknown): TView => {
        const node = instantiate(prefabAsset as Prefab);
        try {
            const view = node.getComponent(viewCtor);
            forgeInvariant(
                view,
                'FORGE_PREFAB_VIEW_ROOT',
                'Prefab "' + node.name + '" must have ' + viewCtor.name + ' on its root',
            );
            if (options?.popupTransition !== undefined) {
                (view as unknown as { enableDefaultPopupTransition: boolean }).enableDefaultPopupTransition =
                    options.popupTransition;
            }
            if (options?.sortingBaseOrder !== undefined) {
                assignWindowSortingOnce(node, options.sortingBaseOrder);
            }
            options?.onCreated?.(view);
            return view;
        } catch (error) {
            node.destroy();
            throw error;
        }
    };
}

/** 创建基于 Creator Node、UITransform 等组件的节点适配器，传给 UI、列表或节点池。 */
export function createCocosNodeHost(): NodeHostAdapter<Node> {
    const ensureTransform = (node: Node): UITransform =>
        node.getComponent(UITransform) ?? node.addComponent(UITransform);
    const ensureOpacity = (node: Node): UIOpacity => node.getComponent(UIOpacity) ?? node.addComponent(UIOpacity);

    return {
        scheduleEndOfFrame: (callback) => onceCocosFrame('afterDraw', callback),
        createNode: (name) => {
            const n = new Node(name);
            n.addComponent(UITransform);
            return n;
        },
        createFullscreenChild(parent, name) {
            const child = new Node(name);
            child.layer = parent.layer;
            child.addComponent(UITransform);
            parent.addChild(child);
            const widget = child.addComponent(Widget);
            widget.isAlignTop = widget.isAlignBottom = widget.isAlignLeft = widget.isAlignRight = true;
            widget.top = widget.bottom = widget.left = widget.right = 0;
            widget.alignMode = Widget.AlignMode.ALWAYS;
            widget.updateAlignment();
            return child;
        },
        cloneNode: (template) => instantiate(template),
        instantiatePrefab: (prefabAsset) => instantiate(prefabAsset as Prefab),
        destroyNode: (node) => {
            if (isValid(node, true)) {
                node.removeFromParent();
                node.destroy();
            }
        },
        isDestroyed: (node) => !isValid(node, true),
        getName: (node) => node.name,
        setName: (node, name) => {
            node.name = name;
        },
        getActive: (node) => node.active,
        setActive: (node, active) => {
            if (node.active !== active) node.active = active;
        },
        getChildren: (node) => node.children,
        appendChild: (parent, child) => {
            if (child.parent !== parent) {
                parent.addChild(child);
            }
        },
        removeFromParent: (node) => {
            node.removeFromParent();
        },
        setSiblingIndex: (node, index) => {
            node.setSiblingIndex(index);
        },
        getPosition: (node) => ({ x: node.position.x, y: node.position.y }),
        setPosition: (node, x, y) => {
            if (node.position.x !== x || node.position.y !== y) {
                node.setPosition(x, y, node.position.z);
            }
        },
        setScale: (node, x, y) => {
            node.setScale(x, y, node.scale.z);
        },
        getSize: (node) => {
            const t = ensureTransform(node);
            return { width: t.width, height: t.height };
        },
        setSize: (node, width, height) => {
            ensureTransform(node).setContentSize(width, height);
        },
        getAnchor: (node) => {
            const t = ensureTransform(node);
            return { x: t.anchorX, y: t.anchorY };
        },
        setAnchor: (node, ax, ay) => {
            ensureTransform(node).setAnchorPoint(ax, ay);
        },
        getOpacity: (node) => ensureOpacity(node).opacity,
        setOpacity: (node, opacity) => {
            ensureOpacity(node).opacity = opacity;
        },
        setInputBlocked: (node, blocked) => {
            const blocker =
                node.getComponent(BlockInputEvents) ?? (blocked ? node.addComponent(BlockInputEvents) : null);
            if (blocker) blocker.enabled = blocked;
        },
        setLabelText: (node, text) => {
            const lbl = node.getComponent(Label) ?? node.addComponent(Label);
            lbl.string = text;
        },
        setSpriteAsset: (node, spriteAsset) => {
            const spr = node.getComponent(Sprite) ?? node.addComponent(Sprite);
            spr.spriteFrame = (spriteAsset as SpriteFrame | null) ?? null;
        },
        onClick: (node, handler) => {
            const btn = node.getComponent(Button) ?? node.addComponent(Button);
            node.on(Button.EventType.CLICK, handler);
            void btn;
            return () => {
                if (isValid(node, true)) {
                    node.off(Button.EventType.CLICK, handler);
                }
            };
        },
        ownsScroll: (node, content) => {
            for (let cursor: Node | null = node; cursor; cursor = cursor.parent) {
                const scroll = cursor.getComponent(ScrollView);
                if (scroll?.enabledInHierarchy && scroll.content === content) return true;
            }
            return false;
        },
        onDrag: (node, handler) => {
            const onTouchMove = (event: EventTouch) => {
                const delta = event.getUIDelta();
                handler(delta.x, delta.y);
            };
            const onMouseWheel = (event: EventMouse) => {
                handler(0, -event.getScrollY() * 0.5);
            };
            node.on(Node.EventType.TOUCH_MOVE, onTouchMove);
            node.on(Node.EventType.MOUSE_WHEEL, onMouseWheel);
            return () => {
                if (isValid(node, true)) {
                    node.off(Node.EventType.TOUCH_MOVE, onTouchMove);
                    node.off(Node.EventType.MOUSE_WHEEL, onMouseWheel);
                }
            };
        },
        onPositionChanged: (node, listener) => {
            const onTransform = (type: number) => {
                if (type & Node.TransformBit.POSITION) {
                    listener(node.position.x, node.position.y);
                }
            };
            node.on(Node.EventType.TRANSFORM_CHANGED, onTransform);
            return () => {
                if (isValid(node, true)) {
                    node.off(Node.EventType.TRANSFORM_CHANGED, onTransform);
                }
            };
        },
    };
}

/** 创建监听 Creator 前后台事件的时钟，监听随 owner 自动移除。 */
export function createCocosClockDriver(owner: ScopeContract, continuesInBackground = false): SystemClockDriver {
    const clock = new SystemClockDriver(continuesInBackground);
    const onHide = () => clock.setBackground(true);
    const onShow = () => clock.setBackground(false);
    game.on(Game.EVENT_HIDE, onHide);
    game.on(Game.EVENT_SHOW, onShow);
    owner.onDispose(() => {
        game.off(Game.EVENT_HIDE, onHide);
        game.off(Game.EVENT_SHOW, onShow);
    });
    return clock;
}

/** 按分包名加载代码，再按注册类名取入口。启动层可据此延迟注册大厅或战斗功能。 */
export async function loadCocosCodeBundleEntry<TEntry>(bundleName: string, className: string): Promise<TEntry> {
    if (!assetManager.getBundle(bundleName)) {
        await new Promise<AssetManager.Bundle>((resolve, reject) => {
            assetManager.loadBundle(bundleName, (err, bundle) => {
                if (err || !bundle) {
                    reject(err ?? new ForgeError('FORGE_BUNDLE_LOAD_FAILED', `Failed loading bundle "${bundleName}"`));
                } else {
                    resolve(bundle);
                }
            });
        });
    }
    const entryCtor = js.getClassByName(className) as unknown as TEntry | null | undefined;
    if (!entryCtor) {
        throw new ForgeError(
            'FORGE_BUNDLE_ENTRY_MISSING',
            `Bundle "${bundleName}" loaded, but registered class "${className}" was not found`,
        );
    }
    return entryCtor;
}
