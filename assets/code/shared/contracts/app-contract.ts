import type {
    AssetCacheContract,
    CalendarClockContract,
    ClockDriver,
    RedDotEngineContract,
    ScopeContract,
    UIManagerContract,
} from '@forge/contracts';
import type { WalletLedger } from '@code/shared/wallet/WalletLedger';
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

export interface LobbyInstallContext<TNode> extends ViewModuleContext<TNode> {
    readonly wallet: WalletLedger;
    readonly calendarClock: CalendarClockContract;
    readonly redDots: RedDotEngineContract<TNode>;
}

export interface BattleInstallContext<TNode> extends ViewModuleContext<TNode> {
    readonly clock: ClockDriver;
    readonly settleBattle: SettleBattle;
}

export interface FeatureBundleInstaller<C, R> {
    install(context: C): R;
}
