import { Game, game, type Node, sys } from 'cc';
import { BYTEDANCE, WECHAT, PREVIEW } from 'cc/env';
import type { FeatureBundleInstaller, StorageBackend } from '@forge/contracts';
import {
    CalendarClock,
    ForgeError,
    PersistStore,
    type Scope,
    TransactionalPersistStore,
    createMiniGameStorageBackend,
    acquireWebStorageWriter,
    type MiniGameStorageApi,
} from '@forge/core';
import { AndroidBackRouter, AssetCache, RedDotEngine, RuntimeTelemetry, UIManager } from '@forge/runtime';
import {
    bindCocosAndroidBackKey,
    createCocosAssetDriver,
    createCocosClockDriver,
    createCocosNodeHost,
    loadCocosCodeBundleEntry,
    onceCocosFrame,
} from '@forge/runtime/cocos-bridge';

import { createCocosConfirmation } from './cocos-confirmation.ts';
import type { UIManagerOptions } from './ui-manager-options';
import { featureRegistrar } from './feature-loader.ts';
import { createPlayerSessions } from './player-session.ts';
import { createCocosResourcePolicy } from './cocos-resources.ts';
import type { ResourcePolicyOptions } from './resource-policy.ts';
import { installPreview } from './preview-inspector.ts';

/** 创建应用时的宿主配置。注入后端时由调用者保证该命名空间独占写入。 */
export interface CocosAppOptions {
    /** 承载应用窗口的节点。 */
    readonly rootNode: Node;
    /** 宿主的生命周期，应用会创建并托管一个子作用域。 */
    readonly owner: Scope;
    /** 同源不同项目使用互不重叠的存档前缀，包含格式版本。 */
    readonly savePrefix: string;
    /** 可以替换为自有的同步存储后端。 */
    readonly storageBackend?: StorageBackend;
    /** 设备预算、预热与内存告警策略。 */
    readonly resources?: ResourcePolicyOptions;
    /** 覆盖默认确认框的视图工厂，业务仍可使用 ui.confirm。 */
    readonly createConfirmation?: UIManagerOptions<Node>['createConfirmation'];
    /** 可替换默认的原生退出行为。 */
    readonly onExit?: () => void;
}
const nativeOwners = new Set<string>();
async function resolveStorageBackend(owner: Scope, prefix: string): Promise<StorageBackend> {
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
        return acquireWebStorageWriter(sys.localStorage, prefix, owner);
    }
    const namespace = prefix.slice(0, prefix.indexOf(':') + 1);
    if (nativeOwners.has(namespace)) throw new ForgeError('FORGE_STORAGE_BUSY', 'Another game session owns this save');
    nativeOwners.add(namespace);
    owner.onDispose(() => {
        nativeOwners.delete(namespace);
    });
    if (WECHAT && isMini(globals.wx)) return createMiniGameStorageBackend(globals.wx);
    if (BYTEDANCE && isMini(globals.tt)) return createMiniGameStorageBackend(globals.tt);
    if (sys.localStorage) return sys.localStorage;

    throw new ForgeError('FORGE_STORAGE_WRITER_UNAVAILABLE', 'Persistent storage is unavailable on this device');
}

/** 从 Cocos 代码分包中加载指定名称的入口类并验证安装接口。 */
export async function loadInstaller<C>(bundle: string, entry: string): Promise<FeatureBundleInstaller<C>> {
    const Installer = await loadCocosCodeBundleEntry<new () => FeatureBundleInstaller<C>>(bundle, entry);
    if (typeof Installer !== 'function' || typeof Installer.prototype?.install !== 'function') {
        throw new ForgeError('FORGE_BUNDLE_INSTALLER_INVALID', `${bundle} entry ${entry} must implement install()`);
    }
    return new Installer();
}

/** 创建一个具有独立生命周期的 Cocos 应用。启动失败时自动释放已获取的写锁和资源。 */
export async function createCocosApp(options: CocosAppOptions) {
    const { owner, rootNode: uiRoot, savePrefix } = options;
    if (!/^[^:]+:/.test(savePrefix) || !savePrefix.endsWith(':'))
        throw new ForgeError('FORGE_STORAGE_PREFIX', 'Expected a storage namespace ending with :');
    const rootScope = owner.child('app');
    try {
        const storageBackend = options.storageBackend ?? (await resolveStorageBackend(rootScope, savePrefix));
        if (rootScope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', 'app');
        const telemetry = PREVIEW ? new RuntimeTelemetry() : undefined;
        const host = createCocosNodeHost();
        const clock = createCocosClockDriver(rootScope);
        const calendarClock = rootScope.own(new CalendarClock(clock));
        const resources = createCocosResourcePolicy(options.resources);
        const assets = rootScope.own(
            new AssetCache(createCocosAssetDriver(), { ...resources.cacheOptions, telemetry }),
        );
        const ui = rootScope.own(
            new UIManager<Node>({
                rootNode: uiRoot,
                host,
                assets,
                clock,
                telemetry,
                createConfirmation: options.createConfirmation ?? createCocosConfirmation,
            }),
        );
        const memory = resources.attach(rootScope, assets, ui);
        const redDots = rootScope.own(new RedDotEngine<Node>(host));
        const persist = rootScope.own(
            new PersistStore(savePrefix, storageBackend, {
                scheduleEndOfFrame: (flush) => onceCocosFrame('afterDraw', flush),
            }),
        );

        const onHide = () => {
            const { failures } = persist.flush();
            if (failures.length) console.error('[Forge] Unsaved preferences on hide', failures);
        };
        game.on(Game.EVENT_HIDE, onHide);
        rootScope.onDispose(() => game.off(Game.EVENT_HIDE, onHide));

        const backRouter = rootScope.own(
            new AndroidBackRouter<Node>({
                ui,
                onChannelExitConfirm:
                    options.onExit ??
                    (() => {
                        if (sys.isNative) game.end();
                    }),
            }),
        );
        bindCocosAndroidBackKey(backRouter, rootScope);

        const storage = rootScope.own(TransactionalPersistStore.open(storageBackend, savePrefix, persist));

        const sessions = createPlayerSessions(rootScope, storage, ui);
        const preview = installPreview(rootScope, ui, assets, storage, clock, memory, sessions.player);
        return {
            scope: rootScope,
            host,
            ui,
            assets,
            storage,
            persist,
            clock,
            calendarClock,
            redDots,
            registerFeature: featureRegistrar(rootScope, ui),
            ...sessions,
            memory,
            preview,
        };
    } catch (error) {
        try {
            rootScope.dispose();
        } catch (cleanup) {
            console.error('[Forge] Startup cleanup failed', cleanup);
        }
        throw error;
    }
}
