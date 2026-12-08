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

/** 小游戏宿主提供的隐私授权入口。 */
export interface MiniGamePrivacyHost {
    /** 请求宿主展示或确认授权，通过 success 或 fail 通知结果。 */
    requirePrivacyAuthorize?(opts: { success: () => void; fail: (err?: unknown) => void }): void;
}

/** 指定渠道、政策版本、同意记录存储和平台授权入口。 */
export interface PrivacyGateOptions {
    /** 当前运行的渠道。 */
    readonly platform: PlatformChannel;
    /** 当前隐私政策版本，升级后按新版本判断授权。 */
    readonly policyVersion: number;
    /** 是否需要显式同意，默认 Android 与 iOS 原生需要。 */
    readonly requiresExplicitConsent?: boolean;
    /** 保存已同意政策版本的普通存储。 */
    readonly persist?: PersistStoreContract;
    /** 可提供小游戏宿主的授权接口。 */
    readonly miniGameHost?: MiniGamePrivacyHost;
}

/** 本地保存的隐私授权记录。 */
interface StoredPrivacyRecord {
    /** 用户最近同意的政策版本。 */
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

/** 管理某渠道和政策版本的隐私授权。通过受保护的读取入口控制设备信息访问。 */
export class PrivacyGate implements PrivacyGateContract {
    /** 当前运行渠道。 */
    readonly platform: PlatformChannel;
    /** 当前生效的隐私政策版本。 */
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

    /** 传入渠道与政策版本，可配置存储及是否需要显式同意。 */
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

    /** 可订阅的隐私状态，界面可据此展示授权入口。 */
    get status(): ReadonlySignal<PrivacyConsentStatus> {
        return this.statusSig;
    }

    /** 当前是否允许执行受保护操作。 */
    get consented(): boolean {
        const s = this.statusSig.peek();
        return s === 'passthrough' || s === 'granted';
    }

    /** 累计拦截的受保护操作次数。 */
    get blockedAttemptCount(): number {
        return this._blockedAttempts;
    }

    /** 登记需要等同意后才执行的初始化函数，返回句柄可撤销登记。 */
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

    /** 检查同意状态后同步执行 reader，fieldName 标记所读取的信息。 */
    readProtectedDeviceInfo<T>(fieldName: string, reader: SyncFn<T>): T {
        assertSyncFunction(reader, 'PrivacyGate.readProtectedDeviceInfo');
        this.assertConsented(fieldName);
        return assertSyncValue(reader(), 'PrivacyGate.readProtectedDeviceInfo');
    }

    /** 检查权限。未获同意时抛出 FORGE_PRIVACY_BLOCKED，operation 用于定位被拦截的操作。 */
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

    /** 记录用户同意当前版本的隐私政策。 */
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

    /** 记录用户拒绝当前版本的隐私政策。 */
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

    /** 等待允许受保护操作。可传 owner 以便界面退出时结束等待。 */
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

    /** 结束授权等待并清理注册的初始化任务。 */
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
