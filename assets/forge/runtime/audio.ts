import type {
    AssetTypeMap,
    AssetKey,
    AssetLease,
    AudioBgmOptions,
    AudioChannelKind,
    AudioEngineContract,
    AudioEngineStats,
    AudioPlaybackTicket,
    AudioSfxOptions,
    ScopeContract,
} from '../contracts';
import { forgeInvariant } from '../core/errors';
import { Scope } from '../core/scope';
import type { BackendVoiceHandle } from './audio-backend';
import type { ActiveBgmState, ActiveSfxInstance, AudioEngineOptions } from './audio-engine-options';
export type {
    BackendVoiceHandle,
    AudioBackendStartInput,
    AudioBackendDriver,
    MiniGameInnerAudioContext,
    MiniGameAudioHost,
    MiniGameAudioBackendOptions,
} from './audio-backend';
export { createMiniGameAudioBackend } from './minigame-audio';
export { type NativeVoiceChannel, type NativeAudioBackendOptions, createNativeAudioBackend } from './native-audio';
export type { AudioEngineOptions } from './audio-engine-options';

/** 管理背景音乐、短音效和语音。调用 sfx 或 bgm 会立即返回票据，音频资源由引擎管理。 */
export class AudioEngine implements AudioEngineContract {
    private readonly rootScope = new Scope('audio-engine');
    private readonly volumes: Record<'master' | AudioChannelKind, number> = {
        master: 1,
        bgm: 1,
        sfx: 1,
        voice: 1,
    };
    private muted = false;
    private disposed = false;
    private readonly defaultMergeWindowMs: number;
    private readonly defaultMaxConcurrency: number;
    private readonly defaultMaxColdDelayMs: number;
    private readonly activeSfxByKey = new Map<string, Set<ActiveSfxInstance>>();
    private readonly lastTriggerByKey = new Map<string, { atMs: number; latestInstance: ActiveSfxInstance | null }>();
    private readonly suspensionHolds = new Map<number, string>();
    private nextHoldId = 0;
    private activeBgm: ActiveBgmState | null = null;
    private bgmSeq = 0;
    private mergedCount = 0;
    private concurrencyDroppedCount = 0;
    private readonly detachClock: () => void;

    /** 注入实际播放后端、共享资源缓存和时钟，按需指定默认音效策略。 */
    constructor(private readonly opts: AudioEngineOptions) {
        this.defaultMergeWindowMs = opts.defaultMergeWindowMs ?? 35;
        this.defaultMaxConcurrency = opts.defaultMaxConcurrencyPerKey ?? 3;
        this.defaultMaxColdDelayMs = opts.defaultMaxColdDelayMs ?? 180;

        this.detachClock = opts.clock.onStateChange(() => {
            this.reconcileSuspension();
        });
    }

    private isSuspended(): boolean {
        return this.opts.clock.background || this.suspensionHolds.size > 0;
    }

    private computeEffectiveVolume(channel: AudioChannelKind, baseVolume: number): number {
        if (this.muted) return 0;
        return Math.max(0, Math.min(1, this.volumes.master * this.volumes[channel] * baseVolume));
    }

    /** 立即触发短音效并返回播放票据。是否需要加载可从票据状态读取。 */
    sfx(key: AssetKey<'AudioClip'>, options: AudioSfxOptions = {}): AudioPlaybackTicket {
        const owner = options.owner;
        if (this.disposed || (owner && owner.disposed)) {
            return Object.freeze({ status: 'dropped-disposed', keyId: key.id, stop: () => {} });
        }
        if (this.isSuspended()) {
            return Object.freeze({ status: 'dropped-suspended', keyId: key.id, stop: () => {} });
        }

        const baseVolume = this.validateUnitVolume(options.volume ?? 1);
        const channel = options.channel ?? 'sfx';
        const mergeWindowMs = options.mergeWindowMs ?? this.defaultMergeWindowMs;
        const maxConcurrency = options.maxConcurrency ?? this.defaultMaxConcurrency;
        const priority = options.priority ?? 0;
        const nowMs = this.opts.clock.monotonicMs();

        // 1. 35ms same-SFX anti-stacking coalescing
        const prevTrigger = this.lastTriggerByKey.get(key.id);
        if (
            prevTrigger &&
            mergeWindowMs > 0 &&
            nowMs - prevTrigger.atMs >= 0 &&
            nowMs - prevTrigger.atMs < mergeWindowMs
        ) {
            this.mergedCount++;
            if (prevTrigger.latestInstance) {
                prevTrigger.latestInstance.baseVolume = Math.min(
                    1,
                    Math.max(prevTrigger.latestInstance.baseVolume, baseVolume) * 1.12,
                );
                prevTrigger.latestInstance.handle.setVolume(
                    this.computeEffectiveVolume(channel, prevTrigger.latestInstance.baseVolume),
                );
            }
            return Object.freeze({ status: 'merged', keyId: key.id, stop: () => {} });
        }

        // 2. Per-SFX concurrency cap
        const keyBucket = this.activeSfxByKey.get(key.id);
        if (keyBucket && keyBucket.size >= maxConcurrency) {
            this.concurrencyDroppedCount++;
            return Object.freeze({ status: 'dropped-concurrency', keyId: key.id, stop: () => {} });
        }

        const resident = this.opts.assets.acquireSync(key, owner ?? this.rootScope);
        if (resident) {
            return this.launchSfxImmediate(key, resident.asset, resident, channel, baseVolume, priority, nowMs, owner);
        }

        // 4. Cold Path: non-blocking background acquire bounded by `maxColdDelayMs` + `owner` Scope
        const maxColdDelayMs = options.maxColdDelayMs ?? this.defaultMaxColdDelayMs;
        const loadScope = (owner ?? this.rootScope).child(`sfx:${key.id}`);
        let cancelled = false;
        let launchedTicket: AudioPlaybackTicket | null = null;

        this.lastTriggerByKey.set(key.id, { atMs: nowMs, latestInstance: null });

        void this.opts.assets
            .acquire(key, loadScope)
            .then((lease) => {
                const elapsedMs = this.opts.clock.monotonicMs() - nowMs;
                if (
                    cancelled ||
                    this.disposed ||
                    loadScope.disposed ||
                    this.isSuspended() ||
                    elapsedMs > maxColdDelayMs
                ) {
                    lease.release();
                    if (!loadScope.disposed) loadScope.dispose();
                    return;
                }
                const curBucket = this.activeSfxByKey.get(key.id);
                if (curBucket && curBucket.size >= maxConcurrency) {
                    this.concurrencyDroppedCount++;
                    lease.release();
                    loadScope.dispose();
                    return;
                }
                launchedTicket = this.launchSfxImmediate(
                    key,
                    lease.asset,
                    lease,
                    channel,
                    baseVolume,
                    priority,
                    this.opts.clock.monotonicMs(),
                    owner,
                    loadScope,
                );
            })
            .catch(() => {
                if (!loadScope.disposed) loadScope.dispose();
            });

        return Object.freeze({
            status: 'loading',
            keyId: key.id,
            stop: () => {
                cancelled = true;
                launchedTicket?.stop();
                if (!loadScope.disposed) loadScope.dispose();
            },
        });
    }

    private launchSfxImmediate(
        key: AssetKey<'AudioClip'>,
        clipAsset: unknown,
        lease: AssetLease<AssetTypeMap['AudioClip']> | null,
        channel: 'sfx' | 'voice',
        baseVolume: number,
        priority: number,
        nowMs: number,
        owner?: ScopeContract,
        loadScope?: ScopeContract,
    ): AudioPlaybackTicket {
        let cleaned = false;
        let instanceRef: ActiveSfxInstance | null = null;

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            if (instanceRef) {
                const bucket = this.activeSfxByKey.get(key.id);
                bucket?.delete(instanceRef);
                if (bucket?.size === 0) {
                    this.activeSfxByKey.delete(key.id);
                }
                const last = this.lastTriggerByKey.get(key.id);
                if (last && last.latestInstance === instanceRef) {
                    last.latestInstance = null;
                }
                instanceRef.detachOwner();
                instanceRef.lease?.release();
            } else {
                lease?.release();
            }
            loadScope?.dispose();
        };

        let handle: BackendVoiceHandle | null;
        try {
            handle = this.opts.backend.startSfx({
                key,
                clipAsset,
                loop: false,
                effectiveVolume: this.computeEffectiveVolume(channel, baseVolume),
                priority,
                startPaused: this.isSuspended(),
                onEnded: cleanup,
            });
        } catch (error) {
            cleanup();
            throw error;
        }

        if (!handle) {
            cleanup();
            this.concurrencyDroppedCount++;
            return Object.freeze({ status: 'dropped-concurrency', keyId: key.id, stop: () => {} });
        }

        const stopVoice = () => {
            if (cleaned) return;
            handle.stop();
            cleanup();
        };

        const detachOwner = owner && !cleaned ? owner.onDispose(stopVoice) : () => {};
        const instance: ActiveSfxInstance = {
            keyId: key.id,
            channel,
            baseVolume,
            startedAtMs: nowMs,
            handle,
            lease,
            detachOwner,
            stop: stopVoice,
        };
        instanceRef = instance;
        if (!cleaned) {
            const bucket = this.activeSfxByKey.get(key.id) ?? new Set<ActiveSfxInstance>();
            this.activeSfxByKey.set(key.id, bucket);
            bucket.add(instance);
            this.lastTriggerByKey.set(key.id, { atMs: nowMs, latestInstance: instance });
        }

        return Object.freeze({
            status: 'playing',
            keyId: key.id,
            stop: stopVoice,
        });
    }

    /** 切换背景音乐，返回本次播放票据。快速切歌时只有当前请求能接管播放。 */
    bgm(key: AssetKey<'AudioClip'>, options: AudioBgmOptions = {}): AudioPlaybackTicket {
        const owner = options.owner;
        if (this.disposed || (owner && owner.disposed)) {
            return Object.freeze({ status: 'dropped-disposed', keyId: key.id, stop: () => {} });
        }

        const baseVolume = this.validateUnitVolume(options.volume ?? 1);
        const loop = options.loop ?? true;
        const seq = ++this.bgmSeq;

        this.teardownActiveBgm();

        const stopThisBgm = () => {
            if (this.activeBgm?.seq === seq) {
                this.stopBgm();
            }
        };
        const detachOwner = owner ? owner.onDispose(stopThisBgm) : () => {};

        const state: ActiveBgmState = {
            seq,
            key,
            baseVolume,
            loop,
            handle: null,
            lease: null,
            detachOwner,
        };
        this.activeBgm = state;

        const resident = this.opts.assets.acquireSync(key, owner ?? this.rootScope);
        if (resident) {
            this.activateBgmVoice(state, resident.asset, resident);
            return Object.freeze({ status: 'playing', keyId: key.id, stop: stopThisBgm });
        }

        const loadScope = (owner ?? this.rootScope).child(`bgm:${key.id}:${seq}`);
        state.loadScope = loadScope;
        void this.opts.assets
            .acquire(key, loadScope)
            .then((lease) => {
                if (this.disposed || this.activeBgm?.seq !== seq) {
                    lease.release();
                    if (!loadScope.disposed) loadScope.dispose();
                    return;
                }
                this.activateBgmVoice(state, lease.asset, lease);
            })
            .catch(() => {
                if (!loadScope.disposed) loadScope.dispose();
                if (this.activeBgm === state) this.teardownActiveBgm();
            });

        return Object.freeze({ status: 'loading', keyId: key.id, stop: stopThisBgm });
    }

    private activateBgmVoice(
        state: ActiveBgmState,
        clipAsset: unknown,
        lease: AssetLease<AssetTypeMap['AudioClip']> | null,
    ): void {
        state.lease = lease;
        try {
            state.handle = this.opts.backend.startBgm({
                key: state.key,
                clipAsset,
                loop: state.loop,
                effectiveVolume: this.computeEffectiveVolume('bgm', state.baseVolume),
                priority: 100,
                startPaused: this.isSuspended(),
                onEnded: () => {
                    if (!state.loop && this.activeBgm?.seq === state.seq) {
                        this.teardownActiveBgm();
                    }
                },
            });
        } catch (error) {
            if (this.activeBgm === state) this.teardownActiveBgm();
            throw error;
        }
    }

    private teardownActiveBgm(): void {
        const prev = this.activeBgm;
        if (!prev) return;
        this.activeBgm = null;
        prev.detachOwner();
        prev.handle?.stop();
        prev.lease?.release();
        prev.loadScope?.dispose();
    }

    /** 停止当前背景音乐。 */
    stopBgm(): void {
        this.bgmSeq++;
        this.teardownActiveBgm();
    }

    /** 设置主音量或指定通道音量，取值 0 到 1。 */
    setVolume(channel: 'master' | AudioChannelKind, volume: number): void {
        const valid = this.validateUnitVolume(volume);
        this.volumes[channel] = valid;
        this.refreshActiveVolumes();
    }
    /** 读取主音量或指定通道音量。 */
    getVolume(channel: 'master' | AudioChannelKind): number {
        return this.volumes[channel];
    }

    /** 切换全局静音。 */
    setMuted(muted: boolean): void {
        if (this.muted === muted) return;
        this.muted = muted;
        this.refreshActiveVolumes();
    }

    private refreshActiveVolumes(): void {
        if (this.activeBgm?.handle) {
            this.activeBgm.handle.setVolume(this.computeEffectiveVolume('bgm', this.activeBgm.baseVolume));
        }
        for (const group of this.activeSfxByKey.values()) {
            for (const inst of group) {
                inst.handle.setVolume(this.computeEffectiveVolume(inst.channel, inst.baseVolume));
            }
        }
    }

    /** 临时暂停音频并返回释放函数。可绑定 owner。所有暂停请求结束且返回前台后才恢复背景音乐。 */
    acquireSuspensionHold(reason: string, owner?: ScopeContract): () => void {
        forgeInvariant(
            typeof reason === 'string' && reason.length > 0,
            'FORGE_AUDIO_HOLD_REASON',
            'Hold reason required',
        );
        if (this.disposed || owner?.disposed) {
            return () => {};
        }
        const id = ++this.nextHoldId;
        this.suspensionHolds.set(id, reason);
        this.reconcileSuspension();

        let released = false;
        let detachOwner = () => {};
        const release = () => {
            if (released) return;
            released = true;
            detachOwner();
            if (this.suspensionHolds.delete(id)) {
                this.reconcileSuspension();
            }
        };
        if (owner) {
            detachOwner = owner.onDispose(release);
        }
        return release;
    }

    private reconcileSuspension(): void {
        if (this.disposed) return;
        const suspended = this.isSuspended();
        if (suspended) {
            this.activeBgm?.handle?.pause();
            for (const group of this.activeSfxByKey.values()) {
                for (const inst of group) {
                    inst.handle.pause();
                }
            }
        } else {
            this.activeBgm?.handle?.resume();
            for (const group of this.activeSfxByKey.values()) {
                for (const inst of group) {
                    inst.handle.resume();
                }
            }
        }
    }

    /** 清理音频后端闲置上下文并返回回收数，适合响应内存告警。 */
    trimIdlePool(): number {
        return this.opts.backend.trimIdlePool();
    }

    /** 查看当前曲目、音效并发、合并及暂停状态。 */
    inspect(): AudioEngineStats {
        let activeSfxCount = 0;
        for (const group of this.activeSfxByKey.values()) {
            activeSfxCount += group.size;
        }
        return Object.freeze({
            backendKind: this.opts.backend.kind,
            bgmKeyId: this.activeBgm?.key.id ?? null,
            bgmPlaying: Boolean(this.activeBgm?.handle) && !this.isSuspended(),
            activeSfxCount,
            pooledContextCount: this.opts.backend.getPooledContextCount(),
            mergedCount: this.mergedCount,
            concurrencyDroppedCount: this.concurrencyDroppedCount,
            suspendedByBackground: this.opts.clock.background,
            suspendedByHold: this.suspensionHolds.size > 0,
            activeHoldCount: this.suspensionHolds.size,
            muted: this.muted,
        });
    }

    private validateUnitVolume(value: number): number {
        forgeInvariant(
            typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
            'FORGE_AUDIO_VOLUME_INVALID',
            `Volume must be a finite number in [0, 1], received ${String(value)}`,
        );
        return value;
    }

    /** 停止播放、解绑时钟并释放后端资源。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachClock();
        this.stopBgm();
        for (const group of Array.from(this.activeSfxByKey.values())) {
            for (const inst of Array.from(group)) {
                inst.stop();
            }
        }
        this.activeSfxByKey.clear();
        this.lastTriggerByKey.clear();
        this.suspensionHolds.clear();
        this.rootScope.dispose();
        this.opts.backend.dispose();
    }
}
