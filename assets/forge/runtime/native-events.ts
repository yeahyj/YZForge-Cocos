import type { BackRouteAction, ClockDriver, Disposable, ScopeContract, UIManagerContract } from '../contracts';
import { ScopedListeners } from '../core/scope.ts';
import { forgeInvariant } from '../core/errors.ts';

// 系统返回键先检查拦截输入的覆盖层，再处理弹窗和非根页面，最后进入渠道退出确认。

/** 将 Android 返回键接到 UI 栈和渠道退出流程。 */
export interface AndroidBackRouterOptions<TNode = unknown> {
    /** 用于判断层级并关闭顶层窗口的管理器。 */
    readonly ui: UIManagerContract<TNode>;
    /** 已到可退出位置时调用的渠道退出确认逻辑。 */
    readonly onChannelExitConfirm: () => void | Promise<boolean | void>;
    /** 引导覆盖层显示时是否拦截系统返回。 */
    readonly blockDuringGuide?: boolean;
}

/** 根据界面层级处理物理返回键，报告本次关闭了什么或为何拦截。 */
export class AndroidBackRouter<TNode = unknown> implements Disposable {
    private handling = false;
    private disposed = false;

    /** 指定界面管理器与最终退出确认回调。 */
    constructor(private readonly opts: AndroidBackRouterOptions<TNode>) {}

    /** 处理一次返回键，检查覆盖层、弹窗和页面，再决定是否触发退出确认。 */
    async dispatchBackKey(): Promise<BackRouteAction> {
        if (this.disposed) return 'ignored-closing';
        if (this.handling) return 'ignored-closing';

        this.handling = true;
        try {
            const snap = this.opts.ui.inspect();

            // 1. Loading / blocking Guide Overlay intercepts physical back
            const blockingOverlay = snap.overlays.some(
                (ov) =>
                    ov.state !== 'closing' &&
                    (ov.overlayKind === 'loading' ||
                        (ov.overlayKind === 'guide' && (this.opts.blockDuringGuide ?? true))),
            );
            if (blockingOverlay) {
                return 'blocked-by-overlay';
            }

            // 2. Popup Stack: close top active popup, or absorb while preparing/entering/closing
            if (snap.popups.length > 0) {
                const topPopup = snap.popups[snap.popups.length - 1];
                if (topPopup.state === 'closing' || topPopup.state === 'entering') {
                    return 'ignored-closing';
                }
                const closed = await this.opts.ui.closeTop('popup');
                return closed ? 'closed-popup' : 'ignored-closing';
            }

            // 3. Secondary Page Stack: pop back to previous page when depth > 1
            if (snap.pages.length > 1) {
                const topPage = snap.pages[snap.pages.length - 1];
                if (topPage.state === 'closing' || topPage.state === 'entering') {
                    return 'ignored-closing';
                }
                const popped = await this.opts.ui.closeTop('page');
                return popped ? 'popped-page' : 'ignored-closing';
            }

            // 4. Root Scene / Root Page -> Channel Exit Confirmation
            if (snap.pages[0]?.state === 'preparing' || snap.pendingScene) return 'ignored-closing';
            await this.opts.onChannelExitConfirm();
            return 'exit-confirm';
        } finally {
            this.handling = false;
        }
    }

    /** 停用返回键路由。 */
    dispose(): void {
        this.disposed = true;
    }
}

// 原生事件按接收顺序排队，前台时在下一个安全帧派发，后台收到的事件等恢复前台再派发。

/** 原生侧发给脚本的事件包。 */
export interface NativeBridgeEnvelope<TPayload = unknown> {
    /** 供监听方订阅的事件名称。 */
    readonly type: string;
    /** 交给业务的事件数据。 */
    readonly payload: TPayload;
    /** 可选稳定标识，用于过滤重复投递。 */
    readonly eventId?: string;
    /** 可选的原生事件序号。 */
    readonly nativeSeq?: number;
}

/** 已进入脚本安全帧的原生事件及其投递信息。 */
export interface DeliveredNativeEvent<TPayload = unknown> extends NativeBridgeEnvelope<TPayload> {
    /** 事件桥在接收时分配的顺序号。 */
    readonly bridgeSeq: number;
    /** 接收时应用是否处于后台。 */
    readonly receivedWhileBackground: boolean;
    /** 实际派发给脚本的时刻，单位毫秒。 */
    readonly deliveredAtMs: number;
}

/** 配置事件派发时机、去重历史和错误处理。 */
export interface NativeOrderedEventBridgeOptions {
    /** 用于检测前后台并记录投递时间的时钟。 */
    readonly clock: ClockDriver;
    /** 安排下一安全帧派发并返回取消函数。 */
    readonly scheduleNextSafeFrame?: (cb: () => void) => () => void;
    /** 最多保留的去重记录数。 */
    readonly maxDedupHistory?: number;
    /** 每个监听函数出错时分别接收异常及对应事件。 */
    readonly onError?: (error: unknown, event: DeliveredNativeEvent) => void;
}

/** 已接收但尚未派发给脚本监听器的原生事件。 */
interface QueuedNativeRecord {
    /** 通过解析的原始事件包。 */
    readonly envelope: NativeBridgeEnvelope;
    /** 本地接收顺序编号。 */
    readonly bridgeSeq: number;
    /** 收到此事件时应用是否在后台。 */
    readonly receivedWhileBackground: boolean;
}

/** 暂存来自原生层的事件，回到前台后在安全帧有序派发。 */
export class NativeOrderedEventBridge implements Disposable {
    private readonly queue: QueuedNativeRecord[] = [];
    private queueHead = 0;
    private readonly listeners = new Map<string, ScopedListeners<[DeliveredNativeEvent]>>();
    private readonly seenIds = new Set<string>();
    private readonly seenOrder: string[] = [];
    private seenCursor = 0;
    private readonly maxDedupHistory: number;
    private readonly scheduleFrame: (cb: () => void) => () => void;
    private readonly detachClock: () => void;

    private nextBridgeSeq = 0;
    private frameScheduled = false;
    private cancelFrame: (() => void) | null = null;
    private flushing = false;
    private disposed = false;

    /** 传入时钟，可替换安全帧调度和错误处理。 */
    constructor(private readonly opts: NativeOrderedEventBridgeOptions) {
        this.maxDedupHistory = opts.maxDedupHistory ?? 256;
        forgeInvariant(
            Number.isSafeInteger(this.maxDedupHistory) && this.maxDedupHistory > 0,
            'FORGE_BRIDGE_HISTORY_INVALID',
            'Native event history must be a positive integer',
        );
        this.scheduleFrame =
            opts.scheduleNextSafeFrame ??
            ((cb) => {
                const timer = setTimeout(cb, 0);
                return () => clearTimeout(timer);
            });

        this.detachClock = opts.clock.onStateChange(() => {
            if (!this.opts.clock.background && this.pendingCount > 0) {
                this.armSafeFrameFlush();
            }
        });
    }

    /** 尚未交给监听方的事件数。 */
    get pendingCount(): number {
        return this.queue.length - this.queueHead;
    }

    /** 按事件类型注册监听，返回解绑函数，可绑定作用域。 */
    on<TPayload = unknown>(
        type: string,
        handler: (event: DeliveredNativeEvent<TPayload>) => void,
        owner?: ScopeContract,
    ): () => void {
        forgeInvariant(!this.disposed, 'FORGE_BRIDGE_DISPOSED', 'NativeOrderedEventBridge is disposed');
        if (owner?.disposed) return () => {};

        let listeners = this.listeners.get(type);
        if (!listeners) {
            listeners = new ScopedListeners<[DeliveredNativeEvent]>(
                () => this.listeners.delete(type),
                (error, event) => this.opts.onError?.(error, event),
            );
            this.listeners.set(type, listeners);
        }
        return listeners.subscribe(handler as (event: DeliveredNativeEvent) => void, owner);
    }

    /** 接收 JSON 文本或事件对象，返回是否成功加入待派发队列。 */
    postFromNative(rawInput: string | NativeBridgeEnvelope): boolean {
        if (this.disposed) return false;
        const parsed: NativeBridgeEnvelope = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
        forgeInvariant(
            parsed &&
                typeof parsed.type === 'string' &&
                parsed.type.length > 0 &&
                (parsed.eventId === undefined || typeof parsed.eventId === 'string') &&
                (parsed.nativeSeq === undefined || Number.isSafeInteger(parsed.nativeSeq)),
            'FORGE_BRIDGE_PAYLOAD_INVALID',
            'Invalid native event type, event ID or sequence',
        );

        if (parsed.eventId !== undefined) {
            if (this.seenIds.has(parsed.eventId)) {
                return false;
            }
            if (this.seenOrder.length === this.maxDedupHistory) this.seenIds.delete(this.seenOrder[this.seenCursor]);
            this.seenIds.add(parsed.eventId);
            this.seenOrder[this.seenCursor] = parsed.eventId;
            this.seenCursor = (this.seenCursor + 1) % this.maxDedupHistory;
        }

        const inBackground = this.opts.clock.background;
        this.queue.push({
            envelope: parsed,
            bridgeSeq: ++this.nextBridgeSeq,
            receivedWhileBackground: inBackground,
        });

        if (!inBackground) this.armSafeFrameFlush();
        return true;
    }

    private armSafeFrameFlush(): void {
        if (this.disposed || this.flushing || this.frameScheduled || this.opts.clock.background || !this.pendingCount) {
            return;
        }
        this.frameScheduled = true;
        this.cancelFrame = this.scheduleFrame(() => {
            this.frameScheduled = false;
            this.cancelFrame = null;
            this.flushInForeground();
        });
    }

    private flushInForeground(): void {
        if (this.disposed || this.flushing || this.opts.clock.background) {
            return;
        }
        this.flushing = true;
        try {
            // 只派发本帧开始前已收到的事件，监听期间新增事件留给下一安全帧。
            const end = this.queue.length;
            while (this.queueHead < end && !this.disposed && !this.opts.clock.background) {
                const item = this.queue[this.queueHead++];
                const delivered: DeliveredNativeEvent = Object.freeze({
                    type: item.envelope.type,
                    payload: item.envelope.payload,
                    eventId: item.envelope.eventId,
                    nativeSeq: item.envelope.nativeSeq,
                    bridgeSeq: item.bridgeSeq,
                    receivedWhileBackground: item.receivedWhileBackground,
                    deliveredAtMs: this.opts.clock.monotonicMs(),
                });

                this.listeners.get(delivered.type)?.emit(delivered);
                if (delivered.type !== '*') this.listeners.get('*')?.emit(delivered);
            }
        } finally {
            this.flushing = false;
            if (this.queueHead === this.queue.length) {
                this.queue.length = this.queueHead = 0;
            } else if (this.queueHead * 2 >= this.queue.length) {
                this.queue.splice(0, this.queueHead);
                this.queueHead = 0;
            }
            this.armSafeFrameFlush();
        }
    }

    /** 停止派发并清理队列、订阅和调度。 */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachClock();
        this.cancelFrame?.();
        this.cancelFrame = null;
        this.queue.length = this.queueHead = 0;
        this.seenIds.clear();
        this.seenOrder.length = 0;
        for (const group of this.listeners.values()) group.clear();
    }
}
