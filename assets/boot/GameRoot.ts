import { _decorator, Color, Director, director, Game, game, Label, Node, sys, UIOpacity, UITransform } from 'cc';
import { BYTEDANCE, WECHAT } from 'cc/env';
import type { StorageBackend } from '@forge/contracts';
import {
    CalendarClock,
    ForgeError,
    PersistStore,
    Scope,
    SecondTicker,
    createMiniGameStorageBackend,
    type MiniGameStorageApi,
} from '@forge/core';
import { AndroidBackRouter, AssetCache, AudioEngine, RedDotEngine, ToastQueue, UIManager } from '@forge/runtime';
import {
    bindCocosAndroidBackKey,
    createCocosAssetDriver,
    createCocosAudioBackend,
    createCocosClockDriver,
    createCocosNodeHost,
    loadCocosCodeBundleEntry,
} from '@forge/runtime/cocos-bridge';
import { ForgeComponent } from '@forge/runtime/forge-component';
import type { FeatureBundleInstallContext, FeatureBundleInstaller } from '@code/shared/contracts/app-contract';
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

function resolveInstaller(loaded: unknown): FeatureBundleInstaller<Node> {
    if (loaded && typeof loaded === 'function') {
        const proto = (loaded as { prototype?: { install?: unknown } }).prototype;
        if (typeof proto?.install === 'function') {
            return new (loaded as new () => FeatureBundleInstaller<Node>)();
        }
    }
    if (loaded && typeof loaded === 'object' && typeof (loaded as { install?: unknown }).install === 'function') {
        return loaded as FeatureBundleInstaller<Node>;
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
        const secondTicker = rootScope.own(new SecondTicker(clock, () => calendarClock.nowMs()));
        const assets = rootScope.own(new AssetCache(createCocosAssetDriver()));
        const ui = rootScope.own(new UIManager<Node>({ rootNode: uiRoot, host, assets, clock }));
        const audioBackend = rootScope.own(createCocosAudioBackend(this.node, 12));
        const audio = rootScope.own(new AudioEngine({ backend: audioBackend, assets, clock }));
        const redDots = rootScope.own(new RedDotEngine<Node>(host));
        const storageBackend = resolveStorageBackend();
        const persist = rootScope.own(
            new PersistStore('yzforge:', storageBackend, {
                scheduleEndOfFrame: host.scheduleEndOfFrame ? (cb) => host.scheduleEndOfFrame!(cb) : undefined,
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
        director.on(Director.EVENT_AFTER_UPDATE, stepToasts);
        rootScope.onDispose(() => director.off(Director.EVENT_AFTER_UPDATE, stepToasts));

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

        const installContext: FeatureBundleInstallContext<Node> = Object.freeze({
            rootScope,
            ui,
            assets,
            audio,
            redDots,
            clock,
            calendarClock,
            secondTicker,
            storageBackend,
            persist,
            toasts,
        });

        const installed = new Map<string, Promise<void>>();
        const installOnce = (bundleName: string, entryClass: string): Promise<void> => {
            const existing = installed.get(bundleName);
            if (existing) return existing;
            const task = (async () => {
                const raw = await loadCocosCodeBundleEntry<unknown>(bundleName, entryClass);
                if (rootScope.disposed) return;
                await resolveInstaller(raw).install(installContext);
            })().catch((err: unknown) => {
                installed.delete(bundleName);
                throw err;
            });
            installed.set(bundleName, task);
            return task;
        };

        rootScope.own(ui.registerBundleLoader('lobby.', () => installOnce(LOBBY_CODE_BUNDLE, LOBBY_ENTRY_CLASS)));
        rootScope.own(ui.registerBundleLoader('battle.', () => installOnce(BATTLE_CODE_BUNDLE, BATTLE_ENTRY_CLASS)));

        void ui.open(LobbyHomePageKey, undefined, { owner: rootScope }).catch((err: unknown) => {
            if (!rootScope.disposed) {
                console.error('[GameRoot] Failed to open LobbyHomePage', err);
            }
        });
    }

    protected override onDispose(): void {
        this.appScope?.dispose();
        this.appScope = undefined;
    }
}
