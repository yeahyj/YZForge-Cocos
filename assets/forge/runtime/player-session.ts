import type { OpenArgs, OpenResult, ReadonlySignal, UIManagerContract, ViewKey } from '@forge/contracts';
import { batch, forgeInvariant, signal, type Scope, type TransactionalPersistStore } from '@forge/core';
import { ScopedListeners } from '../core/scope.ts';
import { featureRegistrar } from './feature-loader.ts';

/** 一次登录绑定的存档和窗口归属。相同玩家重新登录也会得到新的作用域。 */
export interface PlayerSession {
    /** 由宿主认证后提供的稳定标识。 */
    readonly playerId: string;
    /** 当前存档槽，省略时为 default。 */
    readonly slot: string;
    /** 玩家订阅、请求和长期资源的归属。 */
    readonly scope: Scope;
    /** 仅当前玩家和当前槽可见的偏好、账本及事务。 */
    readonly storage: TransactionalPersistStore;
    /** 以当前登录为归属打开窗口，退出或切槽时取消。 */
    open<P, R>(key: ViewKey<P, R>, ...args: [P] extends [void] ? [params?: P] : [params: P]): Promise<OpenResult<R>>;
    /** 仅在本次登录期间可用的分包注册入口。 */
    readonly registerFeature: ReturnType<typeof featureRegistrar>;
    /** 结束上一局并返回新一局的作用域，保留当前登录与存档。 */
    startGame(): Scope;
}

type PlayerIdentity = Pick<PlayerSession, 'playerId' | 'slot'>;
type PlayerSource = ReadonlySignal<PlayerIdentity | null>;
const loginObservers = new WeakMap<PlayerSource, ScopedListeners<[PlayerIdentity]>>();

/** 预览脱敏需要逐次登记登录。以应用的 player 信号隔离观察者，不保留历史会话。 */
export function observePlayerLogins(source: PlayerSource, remember: (identity: PlayerIdentity) => void): () => void {
    const current = source.peek();
    if (current) remember(current);
    let observers = loginObservers.get(source);
    if (!observers) {
        observers = new ScopedListeners(() => loginObservers.delete(source));
        loginObservers.set(source, observers);
    }
    return observers.subscribe(remember);
}

/** 为一个应用创建唯一的玩家切换入口。应用资源和全局偏好在切换时保留。 */
export function createPlayerSessions(
    owner: Scope,
    storage: TransactionalPersistStore,
    ui: Pick<UIManagerContract, 'open' | 'registerBundleLoader'>,
) {
    const current = signal<PlayerSession | null>(null);
    let changing = false;
    let pendingClose: TransactionalPersistStore | undefined;

    function publish(next: PlayerSession | null): void {
        try {
            const observers = next && loginObservers.get(current);
            if (!observers) current.set(next);
            else {
                // 先完成写入，再登记本次登录，最后才允许信号订阅方读取预览快照。
                batch(() => {
                    current.set(next);
                    observers.emit(next);
                });
            }
        } catch (error) {
            if (current.peek() !== next) throw error;
            console.error('[Forge] Player subscriber failed after session change', error);
        }
    }

    function create(playerId: string, slot: string, saves: TransactionalPersistStore): PlayerSession {
        const scope = owner.child('player');
        scope.onDispose(() => {
            if (!changing && current.peek()?.scope === scope) publish(null);
        });
        scope.onDispose(() => {
            // 更晚登记的清理可能在预刷盘之后写入进度。关闭失败时保留句柄供下次切换重试。
            pendingClose = saves;
            saves.closeSession();
            pendingClose = undefined;
        });
        let game: Scope | undefined;
        let starting = false;
        return Object.freeze({
            playerId,
            slot,
            scope,
            storage: saves,
            registerFeature: featureRegistrar(scope, ui),
            open<P, R>(key: ViewKey<P, R>, params?: P) {
                return ui.open(key, ...([params, { owner: scope }] as OpenArgs<P>));
            },
            startGame() {
                forgeInvariant(!starting, 'FORGE_PLAYER_BUSY', 'Cannot start another game during round cleanup');
                starting = true;
                try {
                    game?.dispose();
                    game = scope.child('game');
                    return game;
                } finally {
                    starting = false;
                }
            },
        });
    }

    function change(target: { playerId: string; slot: string } | null, restart = false): PlayerSession | null {
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', owner.label);
        forgeInvariant(
            !changing && !storage.inTransaction,
            'FORGE_PLAYER_BUSY',
            'Cannot switch during a transition or transaction',
        );
        const active = current.peek();
        const same = active && target && active.playerId === target.playerId && active.slot === target.slot;
        if (same && !restart) return active;
        let namespace = '';
        if (target) {
            const { playerId, slot } = target;
            // JSON 元组隔离包含斜线、冒号等字符的玩家标识与槽名，避免组合歧义。
            forgeInvariant(
                typeof playerId === 'string' && playerId.trim() && typeof slot === 'string' && slot.trim(),
                'FORGE_PLAYER_INVALID',
                'Expected non-empty player and slot identifiers',
            );
            namespace = 'player:' + JSON.stringify([playerId, slot]);
            forgeInvariant(namespace.length <= 128, 'FORGE_PLAYER_INVALID', 'Player and slot identifiers are too long');
        }
        changing = true;
        let prepared: TransactionalPersistStore | undefined;
        try {
            pendingClose?.closeSession();
            pendingClose = undefined;
            active?.storage.prepareSessionClose();
            // 先验证目标存档可打开，再结束旧会话。重开同一槽时先释放旧写入句柄。
            if (target && !same) prepared = storage.in(namespace);
            active?.scope.dispose();
            const next = target ? create(target.playerId, target.slot, prepared ?? storage.in(namespace)) : null;
            prepared = undefined;
            publish(next);
            return next;
        } finally {
            try {
                if (current.peek()?.scope.disposed) publish(null);
                prepared?.dispose();
            } finally {
                changing = false;
            }
        }
    }

    return {
        /** 当前会话信号。未登录或应用结束后为 null。 */
        player: current as ReadonlySignal<PlayerSession | null>,
        /** 切换玩家或存档槽。重复选择同一槽保留当前会话。 */
        switchPlayer(playerId: string, slot = 'default'): PlayerSession {
            return change({ playerId, slot })!;
        },
        /** 保留当前玩家和存档槽，重新创建会话与存储句柄。 */
        restartSession(): PlayerSession {
            const active = current.peek();
            forgeInvariant(active, 'FORGE_PLAYER_MISSING', 'No active player');
            return change(active, true)!;
        },
        /** 退出登录并撤销本次登录持有的窗口、分包与存储句柄。 */
        logout(): void {
            change(null);
        },
    };
}
