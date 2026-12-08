import { _decorator, Color, Game, game, Label, Node, sys, UIOpacity, UITransform } from 'cc';
import { BYTEDANCE, WECHAT } from 'cc/env';
import type { StorageBackend } from '@forge/contracts';
import {
    CalendarClock,
    ForgeError,
    PersistStore,
    Scope,
    TransactionalPersistStore,
    createMiniGameStorageBackend,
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
    AccountInstallContext,
    LobbyModule,
    FeatureBundleInstaller,
} from '@code/shared/contracts/app-contract';
import { BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS } from '@code/shared/contracts/battle-contract';
import { LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS, LobbyHomePageKey } from '@code/shared/contracts/lobby-contract';

const { ccclass, property } = _decorator;

function resolveStorageBackend(): StorageBackend {
    const globals = globalThis as typeof globalThis & {
        wx?: Partial<MiniGameStorageApi>;
        tt?: Partial<MiniGameStorageApi>;
    };
    const isMini = (api?: Partial<MiniGameStorageApi>): api is MiniGameStorageApi =>
        typeof api?.getStorageSync === 'function' &&
        typeof api?.setStorageSync === 'function' &&
        typeof api?.removeStorageSync === 'function' &&
        typeof api?.getStorageInfoSync === 'function';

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

/**
 * Application Composition Root mounted in `Bootstrap.scene`.
 * Zero static imports of `lobby` or `battle` implementations — feature code bundles load on demand via `UIManager`.
 */
@ccclass('boot.GameRoot')
export class GameRoot extends ForgeComponent {
    @property(Node) private uiRoot: Node | null = null;

    private appScope?: Scope;

    protected start(): void {
        const uiRoot = this.uiRoot ?? this.node;

        const rootScope = new Scope('app');
        this.appScope = rootScope;

        const host = createCocosNodeHost();
        const clock = createCocosClockDriver(rootScope);
        const calendarClock = rootScope.own(new CalendarClock(clock));
        const assets = rootScope.own(new AssetCache(createCocosAssetDriver()));
        const ui = rootScope.own(new UIManager<Node>({ rootNode: uiRoot, host, assets, clock }));
        const redDots = rootScope.own(new RedDotEngine<Node>(host));
        const storageBackend = resolveStorageBackend();
        const persist = rootScope.own(
            new PersistStore('yzforge:', storageBackend, {
                scheduleEndOfFrame: (flush) => onceCocosFrame('afterDraw', flush),
            }),
        );

        const toastLayer = new Node('ToastOverlay');
        toastLayer.layer = uiRoot.layer;
        toastLayer.addComponent(UITransform).setContentSize(960, 540);
        uiRoot.addChild(toastLayer);
        rootScope.onDispose(() => {
            if (toastLayer.isValid) toastLayer.destroy();
        });

        const toasts = rootScope.own(
            new ToastQueue<Node>({
                container: toastLayer,
                host,
                createToastNode: () => {
                    const item = new Node('ToastItem');
                    item.layer = uiRoot.layer;
                    item.addComponent(UITransform).setContentSize(520, 48);
                    item.addComponent(UIOpacity);
                    const label = item.addComponent(Label);
                    label.fontSize = 28;
                    label.lineHeight = 36;
                    label.color = new Color(255, 248, 220, 255);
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

        const storage = rootScope.own(TransactionalPersistStore.open(storageBackend, 'yzforge:', persist));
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
        const account = feature(
            'lobby.account',
            () => loadInstaller<AccountInstallContext, LobbyModule<Node>>(LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS),
            (entry) => entry.install({ calendarClock, storage }),
        );
        const lobby = feature('lobby.views', account, (module, scope) =>
            module.registerViews({ scope, ui, assets, toasts, redDots }),
        );
        const battle = feature(
            'battle.views',
            () =>
                Promise.all([
                    loadInstaller<BattleInstallContext<Node>, void>(BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS),
                    account(),
                ]),
            ([entry, module], scope) =>
                entry.install({ scope, ui, assets, toasts, clock, settleBattle: module.settleBattle }),
        );
        rootScope.own(ui.registerBundleLoader('lobby.', lobby));
        rootScope.own(ui.registerBundleLoader('battle.', battle));

        void ui.open(LobbyHomePageKey, undefined, { owner: rootScope }).then((result) => {
            if (result.status === 'failed' && !rootScope.disposed) {
                console.error('[GameRoot] Failed to open LobbyHomePage', result.error);
                toasts.show('主界面加载失败，请重新进入');
            }
        });
    }

    protected override onDispose(): void {
        this.appScope?.dispose();
        this.appScope = undefined;
    }
}
