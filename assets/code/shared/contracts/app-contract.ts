import type {
    AssetCacheContract,
    CalendarClockContract,
    ClockDriver,
    PersistStoreContract,
    RedDotEngineContract,
    ScopeContract,
    StorageBackend,
    UIManagerContract,
} from '@forge/contracts';

export interface ToastPort {
    show(message: string, options?: { readonly durationMs?: number; readonly deduplicate?: boolean }): void;
}

export interface FeatureBundleInstallContext<TNode = unknown> {
    readonly rootScope: ScopeContract;
    readonly ui: UIManagerContract<TNode>;
    readonly assets: AssetCacheContract;
    readonly redDots: RedDotEngineContract<TNode>;
    readonly clock: ClockDriver;
    readonly calendarClock: CalendarClockContract;
    readonly storageBackend: StorageBackend;
    readonly persist: PersistStoreContract;
    readonly toasts: ToastPort;
}

export interface FeatureBundleInstaller<TNode = unknown> {
    install(context: FeatureBundleInstallContext<TNode>): Promise<void> | void;
}
