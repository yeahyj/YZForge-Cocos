import {
    type GameConfig,
    type SdkAdapter,
    SdkError,
    type SdkPlatformRegistration,
    type SdkRuntime,
    type SdkSimulation,
} from './sdk-contracts';
import type { MiniGameSdkHost } from './minigame-host';
import { createMiniGameSdkAdapter } from './minigame-adapter';

/** 创建预览或单测用的模拟渠道。可通过 simulation 控制下一次登录或广告的结果。 */
export function createMockSdkAdapter(): SdkAdapter {
    const simulation: SdkSimulation = { nextAd: 'skipped', failNextLogin: false };
    let clipboard = '';
    return {
        id: 'mock',
        simulation,
        login: (signal) => {
            signal.throwIfAborted();
            const fail = simulation.failNextLogin;
            simulation.failNextLogin = false;
            return fail
                ? Promise.reject(new SdkError('SDK_PLATFORM_ERROR', '模拟登录失败'))
                : Promise.resolve({ kind: 'platform', provider: 'mock', code: 'MOCK_ONLY', simulated: true });
        },
        rewardedVideo: (_id, signal, onShown) => {
            signal.throwIfAborted();
            onShown();
            const status = simulation.nextAd;
            simulation.nextAd = 'skipped';
            return status === 'error'
                ? Promise.reject(new SdkError('SDK_AD_FAILED', '模拟广告失败'))
                : Promise.resolve({ status, completedCount: status === 'completed' ? 1 : 0, simulated: true });
        },
        share: () => Promise.resolve({ status: 'invoked', simulated: true }),
        vibrate: () => Promise.resolve(),
        setClipboard: (text) => {
            clipboard = text;
            return Promise.resolve();
        },
        getClipboard: () => Promise.resolve(clipboard),
    };
}

/** 根据配置和实际宿主创建渠道适配器，支持预览模拟和额外登记的平台。 */
export function createPlatformSdkAdapter(
    config: GameConfig,
    runtime: SdkRuntime,
    platforms: readonly SdkPlatformRegistration[] = [],
): SdkAdapter {
    if (!runtime.preview && config.platform !== runtime.platform) {
        throw new SdkError(
            'SDK_PLATFORM_MISMATCH',
            `目标平台 ${config.platform} 与实际宿主 ${runtime.platform} 不一致`,
        );
    }
    if (config.previewMockSdk) {
        if (!runtime.preview) throw new SdkError('SDK_MOCK_BUILD', '模拟 SDK 仅允许编辑器预览');
        return createMockSdkAdapter();
    }
    const custom = platforms.find((platform) => platform.id === runtime.platform);
    if (custom) return custom.create(config, runtime);
    const globals = globalThis as typeof globalThis & { wx?: MiniGameSdkHost; tt?: MiniGameSdkHost };
    if (runtime.platform === 'wechat' || runtime.platform === 'douyin') {
        const host = runtime.platform === 'wechat' ? globals.wx : globals.tt;
        if (!host) throw new SdkError('SDK_HOST_MISSING', '目标平台 SDK 宿主不存在');
        return createMiniGameSdkAdapter(runtime.platform, host);
    }
    if (!['web', 'native'].includes(runtime.platform)) {
        throw new SdkError('SDK_PLATFORM_MISSING', `平台适配器未登记：${runtime.platform}`);
    }
    const nav = typeof navigator === 'undefined' ? undefined : navigator;
    return {
        id: runtime.platform,
        vibrate: nav?.vibrate
            ? (kind, signal) => {
                  signal.throwIfAborted();
                  if (!nav.vibrate(kind === 'long' ? 400 : 20)) {
                      return Promise.reject(new SdkError('SDK_UNSUPPORTED', '浏览器无法执行震动'));
                  }
                  return Promise.resolve();
              }
            : undefined,
        setClipboard: nav?.clipboard?.writeText
            ? (text, signal) => {
                  signal.throwIfAborted();
                  return nav.clipboard.writeText(text);
              }
            : undefined,
        getClipboard: nav?.clipboard?.readText
            ? (signal) => {
                  signal.throwIfAborted();
                  return nav.clipboard.readText();
              }
            : undefined,
    };
}
