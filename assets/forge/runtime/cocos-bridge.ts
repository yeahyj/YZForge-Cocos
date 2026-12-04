import {
    _decorator,
    assetManager,
    AssetManager,
    BlockInputEvents,
    Button,
    Director,
    director,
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
} from 'cc';
import type { ManagedViewInstance, ScopeContract, ViewSessionHandle } from '../contracts';
import { SystemClockDriver } from '../core/clock';
import { ForgeError } from '../core/errors';
import { ForgeComponent } from './forge-component';
import type { NodeHostAdapter } from './node-host';
import { RichTextOrder } from './rich-text-order';
import { playCocosScaleFadeTransition } from './cocos-transition';
export { playCocosScaleFadeTransition } from './cocos-transition';
export { watchCocosViewport } from './cocos-viewport';
export { ForgeComponent } from './forge-component';
export { RichTextOrder } from './rich-text-order';
export { createCocosAssetDriver } from './cocos-assets';
export { createCocosNativeEventBridge, bindCocosAndroidBackKey, createCocosAudioBackend } from './cocos-native';

const { ccclass, property } = _decorator;

const assignedFrames = new WeakMap<ScopeContract, Map<Sprite, { original: SpriteFrame | null; last: SpriteFrame }>>();

/** A pooled node must release references to per-open frames when their visual lease ends. */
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

/**
 * Assigns a static window-layer base offset once on mount for Prefabs carrying imported `cc.Sorting2D`
 * or `RichTextOrder` components, without attaching per-node hierarchy listeners.
 */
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

/**
 * Cocos Creator 3.8.8 Managed View Base Class & Engine Adapters.
 * Keeps strictly 1 `@ccclass` `Component` per `.ts` file as required by Creator 3.8 Scene compiler.
 * Integrates directly with Forge `UIManager` (`ManagedViewInstance<P, R, Node>`) with native transitions,
 * scoped per-frame `onViewTick`, and O(1) dictionary-cached path bindings.
 */
@ccclass('forge.ForgeView')
export class ForgeView<P = void, R = void> extends ForgeComponent implements ManagedViewInstance<P, R, Node> {
    @property({ type: Node, tooltip: 'Authored node used for transition scale and opacity.' })
    protected forgePanel: Node | null = null;
    @property({ type: Node, tooltip: 'Container for viewport and safe-area layout.' })
    protected forgeContent: Node | null = null;
    @property({ type: Node, tooltip: 'Parent for the managed modal backdrop, outside the transition panel.' })
    protected forgeMaskHost: Node | null = null;
    protected session!: ViewSessionHandle<P, R>;
    protected enableDefaultPopupTransition = false;
    protected transitionDurationSec = 0.16;

    onMount(session: ViewSessionHandle<P, R>): void {
        this.session = session;
        this.ensureBoundDictionary();
        if (this.onViewTick !== ForgeView.prototype.onViewTick) {
            const tick = () => {
                if (!session.scope.disposed && isValid(this.node, true) && this.node.activeInHierarchy) {
                    this.onViewTick(Math.min(game.deltaTime, 0.05), session);
                }
            };
            director.on(Director.EVENT_BEFORE_DRAW, tick);
            session.scope.onDispose(() => {
                director.off(Director.EVENT_BEFORE_DRAW, tick);
            });
        }
        this.onBind(session);
    }

    protected onBind(_session: ViewSessionHandle<P, R>): void {
        /* Overridden by concrete Page / Popup / Overlay classes */
    }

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

    protected onViewTick(_dt: number, _session: ViewSessionHandle<P, R>): void {
        /* Optional per-frame tick automatically disposed with `session.scope` */
    }

    onSuspend(): void {
        /* Optional hook when covered by another Page */
    }

    onResume(): void {
        /* Optional hook when uncovered */
    }

    protected resolveTransitionPanelNode(): Node | null {
        return this.enableDefaultPopupTransition ? this.forgePanel : null;
    }

    playEnterTransition(transitionScope: ScopeContract): Promise<void> | void {
        const panel = this.resolveTransitionPanelNode();
        if (!panel) return;
        return playCocosScaleFadeTransition(panel, 'enter', this.transitionDurationSec, transitionScope, this.node);
    }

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

    onResetForPool(): void {
        /* Keeps `pathMap` cached across `keepOne` pool reuse */
    }
}

export function createCocosPrefabViewFactory<P, R, TView extends ForgeView<P, R>>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    viewCtor: new (...args: any[]) => TView,
    options?: {
        readonly popupTransition?: boolean;
        readonly sortingBaseOrder?: number;
        readonly onCreated?: (view: TView) => void;
    },
): (prefabAsset: unknown) => TView {
    return (prefabAsset: unknown): TView => {
        const node = instantiate(prefabAsset as Prefab);
        const view = node.getComponent(viewCtor) ?? node.addComponent(viewCtor);
        if (options?.popupTransition !== undefined) {
            (view as unknown as { enableDefaultPopupTransition: boolean }).enableDefaultPopupTransition =
                options.popupTransition;
        }
        if (options?.sortingBaseOrder !== undefined) {
            assignWindowSortingOnce(node, options.sortingBaseOrder);
        }
        options?.onCreated?.(view);
        return view;
    };
}

/**
 * Adapts real Cocos Creator 3.8.8 `cc.Node` trees to `NodeHostAdapter<Node>`.
 */
export function createCocosNodeHost(): NodeHostAdapter<Node> {
    const ensureTransform = (node: Node): UITransform =>
        node.getComponent(UITransform) ?? node.addComponent(UITransform);
    const ensureOpacity = (node: Node): UIOpacity => node.getComponent(UIOpacity) ?? node.addComponent(UIOpacity);

    return {
        scheduleEndOfFrame(callback) {
            director.once(Director.EVENT_AFTER_DRAW, callback);
            return () => director.off(Director.EVENT_AFTER_DRAW, callback);
        },
        createNode: (name) => {
            const n = new Node(name);
            n.addComponent(UITransform);
            return n;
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
        getParent: (node) => node.parent,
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
        getScale: (node) => ({ x: node.scale.x, y: node.scale.y }),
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
        isInputBlocked: (node) => Boolean(node.getComponent(BlockInputEvents)?.enabled),
        getComponent: (node, componentType) => {
            const stripped = componentType.startsWith('cc.') ? componentType.slice(3) : componentType;
            return node.getComponent(componentType) ?? node.getComponent(stripped);
        },
        setLabelText: (node, text) => {
            const lbl = node.getComponent(Label) ?? node.addComponent(Label);
            lbl.string = text;
        },
        getLabelText: (node) => node.getComponent(Label)?.string ?? '',
        setSpriteAsset: (node, spriteAsset) => {
            const spr = node.getComponent(Sprite) ?? node.addComponent(Sprite);
            spr.spriteFrame = (spriteAsset as SpriteFrame | null) ?? null;
        },
        getSpriteAsset: (node) => node.getComponent(Sprite)?.spriteFrame ?? null,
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
        onDrag: (node, handler) => {
            // When an ancestor `cc.ScrollView` already drives `content` transforms on touch/wheel,
            // avoid double-applying drag deltas — `onPositionChanged` receives ScrollView movement synchronously.
            const hasNativeScrollView = Boolean(
                node.getComponent(ScrollView)?.enabled || node.parent?.getComponent(ScrollView)?.enabled,
            );
            if (hasNativeScrollView) {
                return () => {};
            }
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

/**
 * Creates a `SystemClockDriver` wired directly to Cocos `Game.EVENT_HIDE` / `Game.EVENT_SHOW`
 * so backgrounding pauses foreground timers/transitions and increments monotonic epoch on resume.
 */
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

/**
 * Dynamically loads a local Cocos Code Bundle (e.g. `forge-lobby-code`, configured as mini-game `subpackage`)
 * and resolves its `@ccclass` installer without any static cross-bundle TypeScript value import.
 */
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
