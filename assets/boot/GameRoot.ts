import {
    _decorator,
    Button,
    Color,
    Game,
    game,
    Graphics,
    Label,
    LabelOutline,
    Node,
    sys,
    UIOpacity,
    UITransform,
} from 'cc';
import { BYTEDANCE, WECHAT } from 'cc/env';
import type { StorageBackend } from '@forge/contracts';
import {
    CalendarClock,
    ForgeError,
    PersistStore,
    Scope,
    TransactionalPersistStore,
    createMiniGameStorageBackend,
    acquireWebStorageWriter,
    type MiniGameStorageApi,
} from '@forge/core';
import { AndroidBackRouter, AssetCache, RedDotEngine, ToastQueue, UIManager } from '@forge/runtime';
import {
    bindCocosAndroidBackKey,
    createCocosAssetDriver,
    createCocosClockDriver,
    createCocosNodeHost,
    loadCocosCodeBundleEntry,
    onCocosFrame,
    onceCocosFrame,
} from '@forge/runtime/cocos-bridge';
import { ForgeComponent } from '@forge/runtime/forge-component';
import type {
    BattleInstallContext,
    LobbyInstallContext,
    FeatureBundleInstaller,
} from '@code/shared/contracts/app-contract';
import { BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS, BattleStagePageKey } from '@code/shared/contracts/battle-contract';
import { LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS, LobbyHomePageKey } from '@code/shared/contracts/lobby-contract';

import { WalletLedger } from '@code/shared/wallet/WalletLedger';

const { ccclass, property } = _decorator;

const SAVE_PREFIX = 'yzforge:';
let nativeSaveOwner: Scope | undefined;
async function resolveStorageBackend(owner: Scope): Promise<StorageBackend> {
    const globals = globalThis as typeof globalThis & {
        wx?: Partial<MiniGameStorageApi>;
        tt?: Partial<MiniGameStorageApi>;
    };
    const isMini = (api?: Partial<MiniGameStorageApi>): api is MiniGameStorageApi =>
        typeof api?.getStorageSync === 'function' &&
        typeof api?.setStorageSync === 'function' &&
        typeof api?.removeStorageSync === 'function' &&
        typeof api?.getStorageInfoSync === 'function';

    if (sys.isBrowser && !sys.isNative && !WECHAT && !BYTEDANCE) {
        if (!sys.localStorage)
            throw new ForgeError('FORGE_STORAGE_WRITER_UNAVAILABLE', 'Shared storage is unavailable');
        return acquireWebStorageWriter(sys.localStorage, SAVE_PREFIX, owner);
    }
    if (nativeSaveOwner) throw new ForgeError('FORGE_STORAGE_BUSY', 'Another game session owns this save');
    nativeSaveOwner = owner;
    owner.onDispose(() => {
        nativeSaveOwner = undefined;
    });
    if (WECHAT && isMini(globals.wx)) return createMiniGameStorageBackend(globals.wx);
    if (BYTEDANCE && isMini(globals.tt)) return createMiniGameStorageBackend(globals.tt);
    if (sys.localStorage) return sys.localStorage;

    const memory = new Map<string, string>();
    return {
        getItem: (key) => memory.get(key) ?? null,
        setItem: (key, value) => {
            memory.set(key, value);
        },
        removeItem: (key) => {
            memory.delete(key);
        },
    };
}

async function loadInstaller<C, R>(bundle: string, entry: string): Promise<FeatureBundleInstaller<C, R>> {
    const loaded = await loadCocosCodeBundleEntry<unknown>(bundle, entry);
    if (loaded && typeof loaded === 'function') {
        const proto = (loaded as { prototype?: { install?: unknown } }).prototype;
        if (typeof proto?.install === 'function') {
            return new (loaded as new () => FeatureBundleInstaller<C, R>)();
        }
    }
    if (loaded && typeof loaded === 'object' && typeof (loaded as { install?: unknown }).install === 'function') {
        return loaded as FeatureBundleInstaller<C, R>;
    }
    throw new ForgeError('FORGE_BUNDLE_INSTALLER_INVALID', 'Loaded bundle entry does not implement install()');
}

function drawWarmPill(node: Node, width: number, height: number): void {
    const bg = new Node('PillBg');
    bg.layer = node.layer;
    bg.addComponent(UITransform).setContentSize(width, height);
    const g = bg.addComponent(Graphics);
    g.fillColor = new Color(46, 28, 16, 232);
    g.strokeColor = new Color(242, 202, 122, 240);
    g.lineWidth = 3;
    g.roundRect(-width / 2, -height / 2, width, height, height / 2);
    g.fill();
    g.stroke();
    node.addChild(bg);
}

/** Bootstrap 场景的启动组件。它取得存档写入权后创建钱包、窗口和资源缓存，按需安装大厅或战斗分包。 */
@ccclass('boot.GameRoot')
export class GameRoot extends ForgeComponent {
    @property(Node) private uiRoot: Node | null = null;

    /** 在 Creator 中设为 0 启动大厅，设为正整数直接进入对应关卡。 */
    @property({ tooltip: 'Positive stage ID starts directly in battle' }) initialBattleStage = 0;
    private appScope?: Scope;
    private windows?: UIManager<Node>;
    /** 取得已启动的窗口管理器，启动完成前或场景销毁后为 undefined。 */
    get uiManager() {
        return this.windows;
    }

    /** 场景启动时建立应用作用域，等存档就绪再打开首个页面。 */
    protected start(): void {
        const rootScope = new Scope('app');
        this.appScope = rootScope;
        void resolveStorageBackend(rootScope)
            .then((backend) => {
                if (!rootScope.disposed) this.startWithStorage(rootScope, backend);
            })
            .catch((error: unknown) => {
                if (rootScope.disposed) return;
                rootScope.dispose();
                console.error('[GameRoot] Cannot start game', error);
                const root = this.uiRoot ?? this.node;
                const holder = new Node('StartupNotice');
                holder.layer = root.layer;
                holder.addComponent(UITransform).setContentSize(760, 88);
                drawWarmPill(holder, 760, 88);
                root.addChild(holder);
                const message = new Node('StartupMessage');
                message.layer = root.layer;
                holder.addChild(message);
                const label = message.addComponent(Label);
                label.fontSize = 30;
                label.lineHeight = 40;
                label.color = new Color(255, 246, 224, 255);
                label.string =
                    error instanceof ForgeError && error.code === 'FORGE_STORAGE_BUSY'
                        ? '游戏已在其他标签页运行，关闭后可重新进入'
                        : '无法安全打开存档，请重新进入';
                this.scope.onDispose(() => holder.destroy());
            });
    }

    private startWithStorage(rootScope: Scope, storageBackend: StorageBackend): void {
        const uiRoot = this.uiRoot ?? this.node;
        const host = createCocosNodeHost();
        const clock = createCocosClockDriver(rootScope);
        const calendarClock = rootScope.own(new CalendarClock(clock));
        const assets = rootScope.own(new AssetCache(createCocosAssetDriver()));
        const ui = rootScope.own(new UIManager<Node>({ rootNode: uiRoot, host, assets, clock }));
        this.windows = ui;
        const redDots = rootScope.own(new RedDotEngine<Node>(host));
        const persist = rootScope.own(
            new PersistStore(SAVE_PREFIX, storageBackend, {
                scheduleEndOfFrame: (flush) => onceCocosFrame('afterDraw', flush),
            }),
        );

        const toastLayer = new Node('ToastOverlay');
        toastLayer.layer = uiRoot.layer;
        toastLayer.addComponent(UITransform).setContentSize(1280, 720);
        toastLayer.setPosition(0, 320, 0);
        uiRoot.addChild(toastLayer);
        rootScope.onDispose(() => {
            if (toastLayer.isValid) toastLayer.destroy();
        });

        const toastHost = {
            ...host,
            setLabelText: (node: Node, text: string) => {
                const lbl = node.getComponentInChildren(Label) ?? node.addComponent(Label);
                lbl.string = text;
            },
        };
        const toasts = rootScope.own(
            new ToastQueue<Node>({
                container: toastLayer,
                host: toastHost,
                stackSpacingY: 68,
                createToastNode: () => {
                    const item = new Node('ToastItem');
                    item.layer = uiRoot.layer;
                    item.addComponent(UITransform).setContentSize(468, 56);
                    item.addComponent(UIOpacity);
                    drawWarmPill(item, 468, 56);
                    const textNode = new Node('Text');
                    textNode.layer = uiRoot.layer;
                    textNode.addComponent(UITransform).setContentSize(432, 40);
                    const label = textNode.addComponent(Label);
                    label.fontSize = 24;
                    label.lineHeight = 32;
                    label.isBold = true;
                    label.overflow = Label.Overflow.SHRINK;
                    label.horizontalAlign = Label.HorizontalAlign.CENTER;
                    label.verticalAlign = Label.VerticalAlign.CENTER;
                    label.color = new Color(255, 248, 224, 255);
                    const outline = textNode.addComponent(LabelOutline);
                    outline.color = new Color(54, 28, 12, 220);
                    outline.width = 2;
                    item.addChild(textNode);
                    return item;
                },
            }),
        );

        const stepToasts = () => {
            toasts.step(Math.min(game.deltaTime, 0.05) * 1000);
        };
        onCocosFrame('update', stepToasts, rootScope);

        const onHide = () => {
            persist.flush();
        };
        game.on(Game.EVENT_HIDE, onHide);
        rootScope.onDispose(() => game.off(Game.EVENT_HIDE, onHide));

        const backRouter = rootScope.own(
            new AndroidBackRouter<Node>({
                ui,
                onChannelExitConfirm: () => {
                    if (sys.isNative) game.end();
                },
            }),
        );
        bindCocosAndroidBackKey(backRouter, rootScope);

        const storage = rootScope.own(TransactionalPersistStore.open(storageBackend, SAVE_PREFIX, persist));
        const feature = <T, R>(label: string, load: () => Promise<T>, install: (loaded: T, scope: Scope) => R) => {
            let installed: Promise<R> | undefined;
            return () => {
                if (installed) return installed;
                const scope = rootScope.child(label);
                installed = load()
                    .then((loaded) => {
                        if (scope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', label);
                        return install(loaded, scope);
                    })
                    .catch((error: unknown) => {
                        installed = undefined;
                        scope.dispose();
                        throw error;
                    });
                return installed;
            };
        };
        const wallet = new WalletLedger(storage);
        const lobby = feature(
            'lobby.views',
            () => loadInstaller<LobbyInstallContext<Node>, void>(LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS),
            (entry, scope) => entry.install({ scope, ui, assets, redDots, toasts, wallet, calendarClock }),
        );
        const battle = feature(
            'battle.views',
            () => loadInstaller<BattleInstallContext<Node>, void>(BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS),
            (entry, scope) =>
                entry.install({
                    scope,
                    ui,
                    assets,
                    toasts,
                    clock,
                    settleBattle: (reward) => wallet.settleBattle(reward),
                }),
        );
        rootScope.own(ui.registerBundleLoader('lobby.', lobby));
        rootScope.own(ui.registerBundleLoader('battle.', battle));

        const openLobby = () => {
            if (rootScope.disposed) return;
            void ui.open(LobbyHomePageKey, undefined, { owner: rootScope }).then((result) => {
                if (result.status !== 'failed' || rootScope.disposed) return;
                console.error('[GameRoot] Lobby unavailable', result.error);
                const owner = rootScope.child('retry-lobby');
                const retry = new Node('btn_retry_lobby');
                retry.layer = uiRoot.layer;
                retry.addComponent(UITransform).setContentSize(480, 80);
                drawWarmPill(retry, 480, 80);
                uiRoot.addChild(retry);
                const labelNode = new Node('Caption');
                labelNode.layer = uiRoot.layer;
                retry.addChild(labelNode);
                const label = labelNode.addComponent(Label);
                label.string = '大厅加载失败，点击重试';
                label.fontSize = 30;
                label.lineHeight = 38;
                label.color = new Color(255, 246, 224, 255);
                retry.addComponent(Button);
                const again = () => {
                    owner.dispose();
                    openLobby();
                };
                retry.on(Button.EventType.CLICK, again);
                owner.onDispose(() => {
                    retry.off(Button.EventType.CLICK, again);
                    retry.destroy();
                });
            });
        };
        if (this.initialBattleStage <= 0) {
            openLobby();
            return;
        }
        void ui
            .open(
                BattleStagePageKey,
                { stageId: this.initialBattleStage, runId: wallet.reserveActionId() },
                { owner: rootScope },
            )
            .then((result) => {
                if (rootScope.disposed || result.status === 'cancelled') return;
                if (result.status === 'failed') {
                    console.error('[GameRoot] Battle unavailable', result.error);
                    toasts.show('关卡加载失败，正在返回大厅');
                }
                openLobby();
            });
    }

    /** 场景退出时释放应用作用域及其持有的服务。 */
    protected override onDispose(): void {
        this.appScope?.dispose();
        this.appScope = undefined;
        this.windows = undefined;
    }
}
