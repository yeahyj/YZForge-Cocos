import {
    type GameConfig,
    type GamePaymentResult,
    type InterstitialResult,
    type RewardedResult,
    type SdkCredential,
    type SdkAdapter,
    SdkError,
    type SdkPlatformRegistration,
    type SdkRuntime,
    type SdkSimulation,
} from './sdk-contracts.ts';
import type { MiniGameSdkHost } from './minigame-host';
import type { HttpAbortSignal } from './http';
import { createMiniGameSdkAdapter } from './minigame-adapter.ts';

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

/** 场景模拟器按操作名约束成功回调的类型。 */
interface SdkScenarioResults {
    initialize: void;
    login: SdkCredential;
    rewarded: RewardedResult;
    interstitial: InterstitialResult;
    payment: GamePaymentResult;
}

/** 单次模拟调用。即使上层已取消，仍可按测试时序发送晚到的展示和完成事件。 */
export interface SdkScenarioCall<T> {
    /** 只在本模拟器内递增的调用编号。 */
    readonly id: number;
    /** 会话已发出取消通知，宿主仍可继续响应。 */
    readonly aborted: boolean;
    /** 对视频发送一次已经展示的通知，允许重复或迟到。 */
    shown(): void;
    /** 模拟宿主正常结束。 */
    resolve(result: T): void;
    /** 模拟宿主错误或异常。 */
    reject(error: unknown): void;
}

/**
 * 创建可手动控制响应顺序的测试渠道。默认自动完成初始化，其余调用由 pending 指定的宿主回调推进。
 * 关闭会话时停止未完成的模拟调用。支付只模拟渠道界面，订单仍由业务提供的验单流程判断。
 *
 * @example
 * ```ts
 * const scenario = createSdkScenario();
 * const sdk = new GameSdk({ ...options, adapter: scenario.adapter });
 * await sdk.initialize();
 * const result = sdk.ads.showRewarded('reward', owner);
 * await Promise.resolve();
 * const ad = scenario.pending('rewarded');
 * ad.shown();
 * ad.resolve({ status: 'completed', completedCount: 1, simulated: true });
 * await result;
 * ```
 */
export function createSdkScenario(options: { manualInitialize?: boolean } = {}) {
    type Kind = keyof SdkScenarioResults;
    let sequence = 0;
    const active = new Map<number, { kind: Kind; call: SdkScenarioCall<never> }>();

    function schedule<K extends Kind>(
        kind: K,
        signal: HttpAbortSignal,
        shown = () => {},
    ): Promise<SdkScenarioResults[K]> {
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            const id = ++sequence;
            const call: SdkScenarioCall<SdkScenarioResults[K]> = {
                id,
                get aborted() {
                    return signal.aborted;
                },
                shown,
                resolve(value) {
                    if (active.delete(id)) resolve(value);
                },
                reject(error) {
                    if (active.delete(id)) reject(error);
                },
            };
            active.set(id, { kind, call: Object.freeze(call) });
        });
    }

    const adapter: SdkAdapter = {
        id: 'scenario',
        simulation: 'manual',
        initialize: options.manualInitialize ? (_config, signal) => schedule('initialize', signal) : undefined,
        login: (signal) => schedule('login', signal),
        rewardedVideo: (_id, signal, onShown) => schedule('rewarded', signal, onShown),
        interstitial: (_id, signal, onShown) => schedule('interstitial', signal, onShown),
        paymentSupported: () => true,
        paymentPlatform: () => 'android',
        checkPaymentSession: async (signal) => signal.throwIfAborted(),
        requestGamePayment: (_options, signal) => schedule('payment', signal),
        stop() {
            for (const { call } of active.values()) call.reject(new SdkError('SDK_SCENARIO_STOPPED', '模拟渠道已停止'));
        },
    };
    return Object.freeze({
        adapter,
        /** 按发起顺序读取同类待完成操作，index 从零开始。 */
        pending<K extends Kind>(kind: K, index = 0): SdkScenarioCall<SdkScenarioResults[K]> {
            for (const item of active.values()) {
                if (item.kind === kind && index-- === 0) return item.call;
            }
            throw new SdkError('SDK_SCENARIO_MISSING', '没有匹配的模拟调用：' + kind);
        },
        /** 只列出调用编号、类型和取消状态，避免记录订单、凭据或剪贴板内容。 */
        inspect() {
            return Array.from(active.values(), ({ kind, call }) => ({ kind, id: call.id, aborted: call.aborted }));
        },
    });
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
