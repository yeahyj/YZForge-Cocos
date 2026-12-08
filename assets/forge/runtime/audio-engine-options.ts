import type { AssetTypeMap, AssetCacheContract, AssetKey, AssetLease, ClockDriver, ScopeContract } from '../contracts';
import type { AudioBackendDriver, BackendVoiceHandle } from './audio-backend';

// 统一音频引擎的选项与活动声部。

/** 创建统一音频引擎所需的后端、时钟及默认播放策略。 */
export interface AudioEngineOptions {
    /** 实际执行播放、暂停和回收的驱动。 */
    readonly backend: AudioBackendDriver;
    /** 取得并持有音频资产的缓存。 */
    readonly assets: AssetCacheContract;
    /** 用于判断前后台和播放请求是否过期的时钟。 */
    readonly clock: ClockDriver;
    /** 相同音效合并触发的默认时间窗，毫秒。 */
    readonly defaultMergeWindowMs?: number;
    /** 同一资源同时播放的默认最大实例数。 */
    readonly defaultMaxConcurrencyPerKey?: number;
    /** 冷加载完成后仍允许播出的最大默认延时，毫秒。 */
    readonly defaultMaxColdDelayMs?: number;
}

/** 已启动的音效实例，集中持有声部、资源租约和清理回调。 */
export interface ActiveSfxInstance {
    /** 音效对应的资源标识。 */
    readonly keyId: string;
    /** 音效或语音通道。 */
    readonly channel: 'sfx' | 'voice';
    /** 此次音效自身的音量系数。 */
    baseVolume: number;
    /** 开始播放的毫秒时刻。 */
    readonly startedAtMs: number;
    /** 实际播放的后端声部。 */
    readonly handle: BackendVoiceHandle;
    /** 音频资产租约。 */
    readonly lease: AssetLease<AssetTypeMap['AudioClip']> | null;
    /** 解除使用方作用域的清理关联。 */
    readonly detachOwner: () => void;
    /** 结束播放并释放本次持有。 */
    stop: () => void;
}

/** 当前选中的背景音乐及其加载、播放和生命周期状态。 */
export interface ActiveBgmState {
    /** 快速切换曲目时用于识别过时请求的序号。 */
    readonly seq: number;
    /** 当前曲目的资源键。 */
    readonly key: AssetKey<'AudioClip'>;
    /** 当前曲目的基础音量系数。 */
    readonly baseVolume: number;
    /** 是否循环播放。 */
    readonly loop: boolean;
    /** 已取得的播放声部。 */
    handle: BackendVoiceHandle | null;
    /** 冷加载等待期间持有的作用域。 */
    loadScope?: ScopeContract;
    /** 当前曲目的资源租约。 */
    lease: AssetLease<AssetTypeMap['AudioClip']> | null;
    /** 解除使用方作用域的清理关联。 */
    detachOwner: () => void;
}
