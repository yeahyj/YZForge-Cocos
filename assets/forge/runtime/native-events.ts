import type { BackRouteAction, ClockDriver, Disposable, ScopeContract, UIManagerContract } from '../contracts';
import { forgeInvariant } from '../core/errors';

/* ============================================================================
 * 1. Android Physical Back Router (`KeyCode.MOBILE_BACK` -> 4-Layer UI Stack)
 *    Priority:
 *    1) Active `loading` (or blocking `guide`) Overlay -> intercept & block
 *    2) Top `popup` -> close top popup (or ignore if already closing/preparing)
 *    3) Secondary `page` (`pages.length > 1`) -> pop secondary page
 *    4) Root scene / root page -> channel exit confirmation
 * ========================================================================== */

export interface AndroidBackRouterOptions<TNode = unknown> {
    readonly ui: UIManagerContract<TNode>;
    readonly onChannelExitConfirm: () => void | Promise<boolean | void>;
    readonly blockDuringGuide?: boolean;
}

export class AndroidBackRouter<TNode = unknown> implements Disposable {
    private handling = false;
    private disposed = false;

    constructor(private readonly opts: AndroidBackRouterOptions<TNode>) {}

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

    dispose(): void {
        this.disposed = true;
    }
}

/* ============================================================================
 * 2. Android JNI / iOS Native Ordered Event Bridge
 *    - Buffers raw native events in strict arrival sequence
 *    - ONLY waits for foreground recovery if `clock.background === true` at arrival!
 *      When already in foreground (`!clock.background`), delivers on the very next
 *      safe business frame (`scheduleNextSafeFrame`) so callbacks NEVER stall waiting
 *      for a non-existent future `EVENT_SHOW`!
 * ========================================================================== */

export interface NativeBridgeEnvelope<TPayload = unknown> {
    readonly type: string;
    readonly payload: TPayload;
    readonly eventId?: string;
    readonly nativeSeq?: number;
}

export interface DeliveredNativeEvent<TPayload = unknown> extends NativeBridgeEnvelope<TPayload> {
    readonly bridgeSeq: number;
    readonly receivedWhileBackground: boolean;
    readonly deliveredAtMs: number;
}

export interface NativeOrderedEventBridgeOptions {
    readonly clock: ClockDriver;
    /** Schedules delivery on the next safe engine update frame (uses a new task outside the engine). */
    readonly scheduleNextSafeFrame?: (cb: () => void) => () => void;
    readonly maxDedupHistory?: number;
    readonly onError?: (error: unknown, event: DeliveredNativeEvent) => void;
}

interface QueuedNativeRecord {
    readonly envelope: NativeBridgeEnvelope;
    readonly bridgeSeq: number;
    readonly receivedWhileBackground: boolean;
}

export class NativeOrderedEventBridge implements Disposable {
    private readonly queue: QueuedNativeRecord[] = [];
    private readonly listeners = new Map<string, Set<(event: DeliveredNativeEvent) => void>>();
    private readonly wildcardListeners = new Set<(event: DeliveredNativeEvent) => void>();
    private readonly seenIds = new Set<string>();
    private readonly seenOrder: string[] = [];
    private readonly maxDedupHistory: number;
    private readonly scheduleFrame: (cb: () => void) => () => void;
    private readonly detachClock: () => void;

    private nextBridgeSeq = 0;
    private frameScheduled = false;
    private cancelFrame: (() => void) | null = null;
    private flushing = false;
    private disposed = false;

    constructor(private readonly opts: NativeOrderedEventBridgeOptions) {
        this.maxDedupHistory = Math.max(32, opts.maxDedupHistory ?? 256);
        this.scheduleFrame =
            opts.scheduleNextSafeFrame ??
            ((cb) => {
                const timer = setTimeout(cb, 0);
                return () => clearTimeout(timer);
            });

        this.detachClock = opts.clock.onStateChange(() => {
            // As soon as app returns to foreground, arm safe-frame delivery for buffered JNI events!
            if (!this.opts.clock.background && this.queue.length > 0) {
                this.armSafeFrameFlush();
            }
        });
    }

    get pendingCount(): number {
        return this.queue.length;
    }

    on<TPayload = unknown>(
        type: string,
        handler: (event: DeliveredNativeEvent<TPayload>) => void,
        owner?: ScopeContract,
    ): () => void {
        forgeInvariant(!this.disposed, 'FORGE_BRIDGE_DISPOSED', 'NativeOrderedEventBridge is disposed');
        if (owner?.disposed) return () => {};

        const wrapped = handler as (event: DeliveredNativeEvent) => void;
        let bucket: Set<(event: DeliveredNativeEvent) => void>;
        if (type === '*') {
            bucket = this.wildcardListeners;
        } else {
            let group = this.listeners.get(type);
            if (!group) {
                group = new Set();
                this.listeners.set(type, group);
            }
            bucket = group;
        }
        bucket.add(wrapped);

        let removed = false;
        let detachOwner = () => {};
        const off = () => {
            if (removed) return;
            removed = true;
            bucket.delete(wrapped);
            if (type !== '*' && bucket.size === 0) {
                this.listeners.delete(type);
            }
            detachOwner();
        };
        if (owner) {
            detachOwner = owner.onDispose(off);
        }
        return off;
    }

    /**
     * Entry point called from Android `CocosJavascriptJavaBridge.evalString` / iOS ObjC bridge.
     * Accepts either a serialized JSON string or a structured `NativeBridgeEnvelope`.
     */
    postFromNative(rawInput: string | NativeBridgeEnvelope): boolean {
        if (this.disposed) return false;
        let parsed: NativeBridgeEnvelope;
        if (typeof rawInput === 'string') {
            const obj = JSON.parse(rawInput) as Partial<NativeBridgeEnvelope>;
            forgeInvariant(
                Boolean(obj) && typeof obj.type === 'string' && obj.type.length > 0,
                'FORGE_BRIDGE_PAYLOAD_INVALID',
                'Native event JSON must contain a non-empty string "type"',
            );
            parsed = {
                type: obj.type!,
                payload: obj.payload,
                eventId: obj.eventId,
                nativeSeq: obj.nativeSeq,
            };
        } else {
            forgeInvariant(
                Boolean(rawInput) && typeof rawInput.type === 'string' && rawInput.type.length > 0,
                'FORGE_BRIDGE_PAYLOAD_INVALID',
                'Native event must contain a non-empty string "type"',
            );
            parsed = rawInput;
        }

        if (parsed.eventId !== undefined) {
            if (this.seenIds.has(parsed.eventId)) {
                return false;
            }
            this.seenIds.add(parsed.eventId);
            this.seenOrder.push(parsed.eventId);
            while (this.seenOrder.length > this.maxDedupHistory) {
                const oldest = this.seenOrder.shift()!;
                this.seenIds.delete(oldest);
            }
        }

        const inBackground = this.opts.clock.background;
        this.queue.push({
            envelope: parsed,
            bridgeSeq: ++this.nextBridgeSeq,
            receivedWhileBackground: inBackground,
        });

        // CRITICAL RULE: ONLY wait for resume if currently in background!
        // If already in foreground, schedule immediate next safe business frame!
        if (!inBackground) {
            this.armSafeFrameFlush();
        }
        return true;
    }

    private armSafeFrameFlush(): void {
        if (this.disposed || this.frameScheduled || this.opts.clock.background || this.queue.length === 0) {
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
            const frameCount = this.queue.length;
            for (let i = 0; i < frameCount && !this.disposed && !this.opts.clock.background; i++) {
                const item = this.queue.shift()!;
                const delivered: DeliveredNativeEvent = Object.freeze({
                    type: item.envelope.type,
                    payload: item.envelope.payload,
                    eventId: item.envelope.eventId,
                    nativeSeq: item.envelope.nativeSeq,
                    bridgeSeq: item.bridgeSeq,
                    receivedWhileBackground: item.receivedWhileBackground,
                    deliveredAtMs: this.opts.clock.monotonicMs(),
                });

                const typedGroup = this.listeners.get(delivered.type);
                if (typedGroup) {
                    for (const fn of Array.from(typedGroup)) {
                        try {
                            fn(delivered);
                        } catch (err) {
                            this.opts.onError?.(err, delivered);
                        }
                    }
                }
                for (const fn of Array.from(this.wildcardListeners)) {
                    try {
                        fn(delivered);
                    } catch (err) {
                        this.opts.onError?.(err, delivered);
                    }
                }
            }
        } finally {
            this.flushing = false;
            if (!this.disposed && !this.opts.clock.background && this.queue.length > 0) {
                this.armSafeFrameFlush();
            }
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachClock();
        this.cancelFrame?.();
        this.cancelFrame = null;
        this.queue.length = 0;
        this.listeners.clear();
        this.wildcardListeners.clear();
    }
}
