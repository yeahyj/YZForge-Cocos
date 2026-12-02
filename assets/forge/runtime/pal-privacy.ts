import type {
    Disposable,
    PersistKey,
    PersistStoreContract,
    PlatformChannel,
    PrivacyConsentStatus,
    PrivacyGateContract,
    ReadonlySignal,
    ScopeContract,
    SyncFn,
} from '../contracts';
import { ForgeError, assertSyncFunction, assertSyncValue, forgeInvariant } from '../core/errors';
import { signal } from '../core/signals';

export interface MiniGamePrivacyHost {
    requirePrivacyAuthorize?(opts: { success: () => void; fail: (err?: unknown) => void }): void;
}

export interface PrivacyGateOptions {
    readonly platform: PlatformChannel;
    readonly policyVersion: number;
    /** Defaults to `true` on `'android-apk'` and `'ios-app'`, `false` (auto-passthrough) on `'wechat'`, `'douyin'`, `'web-preview'`. */
    readonly requiresExplicitConsent?: boolean;
    readonly persist?: PersistStoreContract;
    readonly miniGameHost?: MiniGamePrivacyHost;
}

interface StoredPrivacyRecord {
    readonly consentedPolicyVersion: number;
}

function createPrivacyPersistKey(): PersistKey<StoredPrivacyRecord | null> {
    return {
        id: 'pal.privacy.consent',
        version: 1,
        defaultValue: () => null,
        validate: (v): v is StoredPrivacyRecord | null => {
            if (v === null) return true;
            if (!v || typeof v !== 'object') return false;
            const rec = v as Partial<StoredPrivacyRecord>;
            return typeof rec.consentedPolicyVersion === 'number' && Number.isSafeInteger(rec.consentedPolicyVersion);
        },
    };
}

/**
 * Compliance PrivacyGate:
 * - WeChat / Douyin Mini-Game: automatic passthrough (`status = 'passthrough'`) so mini-game startup
 *   never pops a redundant APK privacy modal; optionally delegates to `wx.requirePrivacyAuthorize`.
 * - Domestic Android APK / iOS App: strictly blocks ALL third-party SDK initialization and sensitive
 *   device identifier reads (`OAID`, `IMEI`, `AndroidID`, `MAC`, `IDFA`, clipboard) until the user
 *   explicitly accepts the current `policyVersion`!
 */
export class PrivacyGate implements PrivacyGateContract {
    readonly platform: PlatformChannel;
    readonly policyVersion: number;
    private readonly statusSig;
    private readonly persistKey = createPrivacyPersistKey();
    private readonly waiters = new Set<{
        resolve: () => void;
        reject: (err: unknown) => void;
        cleanup: () => void;
    }>();
    private readonly sdkInitializers: Array<{
        id: string;
        initialized: boolean;
        init: () => void | Promise<void>;
    }> = [];
    private _blockedAttempts = 0;
    private disposed = false;

    constructor(private readonly opts: PrivacyGateOptions) {
        forgeInvariant(
            Number.isSafeInteger(opts.policyVersion) && opts.policyVersion > 0,
            'FORGE_PRIVACY_VERSION_INVALID',
            'policyVersion must be a positive safe integer',
        );
        this.platform = opts.platform;
        this.policyVersion = opts.policyVersion;

        const needsConsent =
            opts.requiresExplicitConsent ?? (opts.platform === 'android-apk' || opts.platform === 'ios-app');

        let initialStatus: PrivacyConsentStatus;
        if (!needsConsent) {
            initialStatus = 'passthrough';
        } else {
            const saved = opts.persist?.get(this.persistKey) ?? null;
            initialStatus =
                saved !== null && saved.consentedPolicyVersion >= opts.policyVersion ? 'granted' : 'pending';
        }

        this.statusSig = signal<PrivacyConsentStatus>(initialStatus);
    }

    get status(): ReadonlySignal<PrivacyConsentStatus> {
        return this.statusSig;
    }

    get consented(): boolean {
        const s = this.statusSig.peek();
        return s === 'passthrough' || s === 'granted';
    }

    get blockedAttemptCount(): number {
        return this._blockedAttempts;
    }

    /**
     * Registers a 3rd-party SDK initializer.
     * - On domestic APK before consent: **strictly deferred** (zero execution before `grantConsent()`).
     * - Once consented (or immediately on mini-game passthrough): executes in registration order.
     */
    registerThirdPartySdk(sdkId: string, init: () => void | Promise<void>): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_PRIVACY_DISPOSED', 'PrivacyGate is disposed');
        forgeInvariant(sdkId.trim().length > 0, 'FORGE_PRIVACY_SDK_ID', 'SDK id is required');
        const entry = { id: sdkId, initialized: false, init };
        this.sdkInitializers.push(entry);

        if (this.consented) {
            entry.initialized = true;
            void Promise.resolve().then(() => entry.init());
        }

        return Object.freeze({
            dispose: () => {
                const idx = this.sdkInitializers.indexOf(entry);
                if (idx >= 0) this.sdkInitializers.splice(idx, 1);
            },
        });
    }

    /**
     * Guards any synchronous sensitive device-info read (`IMEI`, `OAID`, `AndroidID`, `IDFA`, `DeviceModel`).
     * Throws `FORGE_PRIVACY_BLOCKED` and increments `blockedAttemptCount` if user has NOT consented yet!
     */
    readProtectedDeviceInfo<T>(fieldName: string, reader: SyncFn<T>): T {
        assertSyncFunction(reader, 'PrivacyGate.readProtectedDeviceInfo');
        this.assertConsented(fieldName);
        return assertSyncValue(reader(), 'PrivacyGate.readProtectedDeviceInfo');
    }

    assertConsented(operation: string): void {
        forgeInvariant(!this.disposed, 'FORGE_PRIVACY_DISPOSED', 'PrivacyGate disposed');
        if (!this.consented) {
            this._blockedAttempts++;
            throw new ForgeError(
                'FORGE_PRIVACY_BLOCKED',
                `Cannot access "${operation}" before privacy policy v${this.policyVersion} consent`,
            );
        }
    }

    grantConsent(): void {
        forgeInvariant(!this.disposed, 'FORGE_PRIVACY_DISPOSED', 'PrivacyGate is disposed');
        if (this.statusSig.peek() === 'passthrough') return;

        this.opts.persist?.set(this.persistKey, { consentedPolicyVersion: this.policyVersion });
        this.opts.persist?.flush();
        this.statusSig.set('granted');

        for (const w of Array.from(this.waiters)) {
            w.cleanup();
            w.resolve();
        }
        this.waiters.clear();

        for (let i = 0; i < this.sdkInitializers.length; i++) {
            const entry = this.sdkInitializers[i];
            if (!entry.initialized) {
                entry.initialized = true;
                void Promise.resolve().then(() => entry.init());
            }
        }
    }

    declineConsent(): void {
        forgeInvariant(!this.disposed, 'FORGE_PRIVACY_DISPOSED', 'PrivacyGate is disposed');
        if (this.statusSig.peek() === 'passthrough') return;

        this.statusSig.set('declined');
        const err = new ForgeError('FORGE_PRIVACY_DECLINED', 'User declined privacy policy');
        for (const w of Array.from(this.waiters)) {
            w.cleanup();
            w.reject(err);
        }
        this.waiters.clear();
    }

    whenConsented(owner?: ScopeContract): Promise<void> {
        if (owner?.disposed) {
            return Promise.reject(
                new ForgeError('FORGE_SCOPE_DISPOSED', 'Scope disposed while awaiting privacy consent'),
            );
        }
        if (this.statusSig.peek() === 'passthrough') {
            if (this.opts.miniGameHost?.requirePrivacyAuthorize) {
                return new Promise<void>((resolve, reject) => {
                    this.opts.miniGameHost!.requirePrivacyAuthorize!({
                        success: () => resolve(),
                        fail: () =>
                            reject(
                                new ForgeError('FORGE_PRIVACY_DECLINED', 'Mini-game privacy authorization rejected'),
                            ),
                    });
                });
            }
            return Promise.resolve();
        }
        if (this.consented) {
            return Promise.resolve();
        }
        if (this.statusSig.peek() === 'declined') {
            return Promise.reject(new ForgeError('FORGE_PRIVACY_DECLINED', 'Privacy policy was declined'));
        }

        return new Promise<void>((resolve, reject) => {
            let detachOwner = () => {};
            const waiter = {
                resolve,
                reject,
                cleanup: () => {
                    this.waiters.delete(waiter);
                    detachOwner();
                },
            };
            this.waiters.add(waiter);
            if (owner) {
                detachOwner = owner.onDispose(() => {
                    waiter.cleanup();
                    reject(new ForgeError('FORGE_SCOPE_DISPOSED', 'Scope disposed while awaiting privacy consent'));
                });
            }
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        const err = new ForgeError('FORGE_PRIVACY_DISPOSED', 'PrivacyGate disposed');
        for (const w of Array.from(this.waiters)) {
            w.cleanup();
            w.reject(err);
        }
        this.waiters.clear();
        this.sdkInitializers.length = 0;
    }
}
