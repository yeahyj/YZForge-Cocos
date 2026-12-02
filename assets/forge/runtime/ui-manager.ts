import type { UIManagerOptions } from './ui-manager-options';
import type {
    Disposable,
    OpenArgs,
    OpenResult,
    PopupQueueOptions,
    ReadonlySignal,
    UILayer,
    UIManagerContract,
    UIStackSnapshot,
    ViewDescriptor,
    ViewKey,
} from '../contracts';
import type { RuntimeNode } from './node-host';
import { WindowStackState } from './window-stack-state';
import * as windowRegistration from './window-registration';
import * as windowPopupQueue from './window-popup-queue';
import * as windowClosing from './window-closing';
import * as windowLayers from './window-layers';
import * as windowOpening from './window-opening';

/**
 * Four-Layer Stack UIManager (`scene` / `page` / `popup` / `overlay`) with:
 * - Three-state `open()` (`completed` | `cancelled` | `failed`)
 * - One-line sugar `modal()` returning `R | undefined`
 * - Priority + FIFO face-slap queue `enqueuePopup()`
 * - Strict Two-Phase Close:
 *   Phase 1 locks input & disposes business subscriptions immediately on the same frame
 *   while keeping node + texture leases alive during exit transition;
 *   Phase 2 hides node and synchronously disposes/pools resources once exit finishes!
 * - `keepOne` instance pool with generation guards against late transition callbacks!
 */
export class UIManager<TNode extends RuntimeNode = RuntimeNode> implements UIManagerContract<TNode> {
    private readonly windows: WindowStackState<TNode>;

    constructor(options: UIManagerOptions<TNode>) {
        this.windows = new WindowStackState<TNode>(options, () => {
            void windowPopupQueue.pumpPopupQueue(this.windows);
        });
    }

    get stack(): ReadonlySignal<UIStackSnapshot> {
        return windowRegistration.stack(this.windows);
    }

    register<P, R, L extends UILayer>(descriptor: ViewDescriptor<P, R, L, TNode>): Disposable {
        return windowRegistration.register<TNode, P, R, L>(this.windows, descriptor);
    }

    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable {
        return windowRegistration.registerBundleLoader(this.windows, viewIdPrefix, loader);
    }

    open<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<OpenResult<R>> {
        return windowOpening.open<TNode, P, R>(this.windows, key, ...args);
    }

    modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined> {
        return windowPopupQueue.modal<TNode, P, R>(this.windows, key, ...args);
    }

    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>> {
        return windowPopupQueue.enqueuePopup<TNode, P, R>(this.windows, key, params, options);
    }

    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean> {
        return windowClosing.closeTop(this.windows, targetLayer);
    }

    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean> {
        return windowClosing.closeView<TNode, P, R>(this.windows, key);
    }

    purgeIdlePool(): number {
        return windowLayers.purgeIdlePool(this.windows);
    }

    inspect(): UIStackSnapshot {
        return windowLayers.inspect(this.windows);
    }

    dispose(): void {
        return windowClosing.dispose(this.windows);
    }
}

export { type UIManagerOptions } from './ui-manager-options';
