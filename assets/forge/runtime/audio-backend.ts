import type { AssetKey } from '../contracts';
import { ForgeError } from '../core/errors.ts';

/** 按顺序尝试全部关闭操作。一个宿主声部出错也必须释放其余资源。 */
export function disposeAudioResources(actions: readonly (() => void)[]): void {
    const failures: unknown[] = [];
    for (const action of actions) {
        try {
            action();
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length) throw new ForgeError('FORGE_AUDIO_DISPOSE_FAILED', 'Audio shutdown failed', { failures });
}

// 音频后端的统一播放接口。

/** 后端一次实际播放的控制句柄，由 AudioEngine 持有。 */
export interface BackendVoiceHandle {
    /** 调整已计算完通道和主音量的最终音量。 */
    setVolume(effectiveVolume: number): void;
    /** 暂时停止播放，保留进度。 */
    pause(): void;
    /** 从暂停位置继续播放。 */
    resume(): void;
    /** 结束此次播放并释放声部占用。 */
    stop(): void;
}

/** 音频引擎交给后端的一次播放请求。 */
export interface AudioBackendStartInput {
    /** 正在播放的音频资源键。 */
    readonly key: AssetKey<'AudioClip'>;
    /** 资源缓存交付的实际音频资产。 */
    readonly clipAsset: unknown;
    /** 是否循环播放。 */
    readonly loop: boolean;
    /** 已合并各级音量后的系数。 */
    readonly effectiveVolume: number;
    /** 并发竞争时使用的播放优先级。 */
    readonly priority: number;
    /** 是否以暂停状态启动。 */
    readonly startPaused: boolean;
    /** 播放结束、后端失败或被抢占时通知引擎回收本次持有。 */
    readonly onEnded: () => void;
}

/** 将引擎的播放请求连接到小游戏或原生声部。 */
export interface AudioBackendDriver {
    /** 当前后端类型。 */
    readonly kind: 'minigame' | 'native';
    /** 启动背景音乐并返回可控制该声部的句柄。 */
    startBgm(input: AudioBackendStartInput): BackendVoiceHandle;
    /** 尝试分配声部播放音效。无法分配时返回 null。 */
    startSfx(input: AudioBackendStartInput): BackendVoiceHandle | null;
    /** 清理闲置播放上下文并返回清理数。 */
    trimIdlePool(): number;
    /** 读取池内上下文数量。 */
    getPooledContextCount(): number;
    /** 释放后端持有的音频对象。 */
    dispose(): void;
}

// 小游戏使用独立的背景音乐上下文，音效使用可复用的上下文池。

/** 小游戏宿主的单个音频上下文，由适配器创建、复用及销毁。 */
export interface MiniGameInnerAudioContext {
    /** 宿主可播放的文件地址。 */
    src: string;
    /** 是否循环。 */
    loop: boolean;
    /** 播放音量，范围 0 至 1。 */
    volume: number;
    /** 是否遵循设备静音开关。 */
    obeyMuteSwitch?: boolean;
    /** 开始或继续播放。 */
    play(): void;
    /** 暂停并保留进度。 */
    pause(): void;
    /** 停止此音频。 */
    stop(): void;
    /** 跳转到给定的秒数。 */
    seek?(positionSec: number): void;
    /** 释放宿主音频对象。 */
    destroy(): void;
    /** 监听自然播放结束。 */
    onEnded(cb: () => void): void;
    /** 解除播放结束监听。 */
    offEnded?(cb: () => void): void;
    /** 监听主动停止。 */
    onStop?(cb: () => void): void;
    /** 解除停止监听。 */
    offStop?(cb: () => void): void;
    /** 监听播放错误。 */
    onError?(cb: (err: unknown) => void): void;
    /** 解除错误监听。 */
    offError?(cb: (err: unknown) => void): void;
}

/** 创建和配置小游戏音频上下文的宿主接口。 */
export interface MiniGameAudioHost {
    /** 创建一个独立的音频上下文。 */
    createInnerAudioContext(): MiniGameInnerAudioContext;
    /** 设置宿主的混音及静音开关策略。 */
    setInnerAudioOption?(opts: { mixWithOther?: boolean; obeyMuteSwitch?: boolean }): void;
}

/** 对接小游戏音频 API 和音频资源地址。 */
export interface MiniGameAudioBackendOptions {
    /** 提供小游戏音频上下文的宿主对象。 */
    readonly host: MiniGameAudioHost;
    /** 允许留存的音效上下文上限。 */
    readonly maxSfxPoolSize?: number;
    /** 把资源键和实际资产转成宿主可播放的地址。 */
    readonly resolveClipSrc?: (key: AssetKey<'AudioClip'>, clipAsset: unknown) => string;
}

/** 从小游戏音频资产解析可交给 InnerAudioContext 的播放地址，必要时回退到资源键路径。 */
export function defaultResolveClipSrc(key: AssetKey<'AudioClip'>, clipAsset: unknown): string {
    if (typeof clipAsset === 'string' && clipAsset.length > 0) {
        return clipAsset;
    }
    if (clipAsset && typeof clipAsset === 'object') {
        const candidate = clipAsset as { nativeUrl?: string; url?: string; src?: string };
        if (typeof candidate.nativeUrl === 'string' && candidate.nativeUrl.length > 0) {
            return candidate.nativeUrl;
        }
        if (typeof candidate.src === 'string' && candidate.src.length > 0) {
            return candidate.src;
        }
        if (typeof candidate.url === 'string' && candidate.url.length > 0) {
            return candidate.url;
        }
    }
    return `${key.bundle}/${key.path}`;
}
