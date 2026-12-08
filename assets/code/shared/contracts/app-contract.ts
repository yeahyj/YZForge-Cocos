import type {
    AssetCacheContract,
    CalendarClockContract,
    ClockDriver,
    RedDotEngineContract,
    ScopeContract,
    UIManagerContract,
} from '@forge/contracts';
import type { TransactionalPersistStore } from '@forge/core';
import type { SettleBattle } from './battle-contract';

export interface ToastPort {
    show(message: string, options?: { readonly durationMs?: number; readonly deduplicate?: boolean }): void;
}

interface ViewModuleContext<TNode> {
    readonly scope: ScopeContract;
    readonly ui: UIManagerContract<TNode>;
    readonly assets: AssetCacheContract;
    readonly toasts: ToastPort;
}

export interface AccountInstallContext {
    readonly calendarClock: CalendarClockContract;
    readonly storage: TransactionalPersistStore;
}

export interface LobbyInstallContext<TNode> extends ViewModuleContext<TNode> {
    readonly redDots: RedDotEngineContract<TNode>;
}

export interface LobbyModule<TNode> {
    readonly settleBattle: SettleBattle;
    registerViews(context: LobbyInstallContext<TNode>): void;
}

export interface BattleInstallContext<TNode> extends ViewModuleContext<TNode> {
    readonly clock: ClockDriver;
    readonly settleBattle: SettleBattle;
}

export interface FeatureBundleInstaller<C, R> {
    install(context: C): R;
}
