import type { ClockDriver, OverlayKind, Confirmation, ManagedViewInstance, ScopeContract } from '../contracts';

import type { RuntimeTelemetry } from './telemetry';

import type { AssetCache } from './asset-cache';
import type { NodeHostAdapter, RuntimeNode } from './node-host';

/** 覆盖层内部使用的显示排序，值越大越靠前。 */
export const OVERLAY_ORDER: Readonly<Record<OverlayKind, number>> = Object.freeze({
    /** 引导遮罩的默认顺序。 */
    guide: 10,
    /** 轻提示的默认顺序。 */
    toast: 20,
    /** 加载遮罩的默认顺序。 */
    loading: 30,
});

/** 为界面栈指定挂载根节点、宿主适配器、资源缓存与时钟。 */
export interface UIManagerOptions<TNode extends RuntimeNode> {
    /** 承载各 UI 层的根节点。 */
    readonly rootNode: TNode;
    /** 负责创建层节点、调整前后顺序和控制输入的宿主。 */
    readonly host: Pick<
        NodeHostAdapter<TNode>,
        | 'createFullscreenChild'
        | 'destroyNode'
        | 'isDestroyed'
        | 'setActive'
        | 'appendChild'
        | 'removeFromParent'
        | 'setSiblingIndex'
        | 'setInputBlocked'
    >;
    /** 获取预制体与预加载资源的共享缓存。 */
    readonly assets: AssetCache;
    /** 记录生命周期时间并控制过渡超时的时钟。 */
    readonly clock: ClockDriver;
    /** 可选的打开与回收耗时采集器。 */
    readonly telemetry?: RuntimeTelemetry;
    /** 视图未单独设置时的默认退场等待上限，单位毫秒。 */
    readonly defaultExitTimeoutMs?: number;
    /** 按需创建项目通用确认框。Cocos 应用提供默认实现。 */
    readonly createConfirmation?: (visualScope: ScopeContract) => ManagedViewInstance<Confirmation, boolean, TNode>;
    /** 接收管理器报告的异常，便于接入项目日志。 */
    readonly onError?: (error: unknown) => void;
}
