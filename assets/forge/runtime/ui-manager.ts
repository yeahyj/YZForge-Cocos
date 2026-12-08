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
import { open } from './window-opening';
import { closeTop, closeView, dispose } from './window-closing';

/** Opens and closes scoped views in the scene, page, popup and overlay layers. */
export class UIManager<TNode extends RuntimeNode = RuntimeNode> implements UIManagerContract<TNode> {
    private readonly windows: WindowStackState<TNode>;

    constructor(options: UIManagerOptions<TNode>) {
        this.windows = new WindowStackState(options);
    }

    get stack(): ReadonlySignal<UIStackSnapshot> {
        return this.windows.stackSig;
    }

    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable {
        return this.windows.register(descriptor);
    }

    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable {
        return this.windows.registerBundleLoader(viewIdPrefix, loader);
    }

    open<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<OpenResult<R>> {
        return open(this.windows, key, ...args);
    }

    async modal<P, R>(key: ViewKey<P, R>, ...args: OpenArgs<P>): Promise<R | undefined> {
        const result = await this.open(key, ...args);
        return result.status === 'completed' ? result.value : undefined;
    }

    enqueuePopup<P, R>(key: ViewKey<P, R, 'popup'>, params: P, options?: PopupQueueOptions): Promise<OpenResult<R>> {
        return this.windows.popupQueue.enqueue(key, params, options);
    }

    closeTop(targetLayer?: 'popup' | 'page'): Promise<boolean> {
        return closeTop(this.windows, targetLayer);
    }

    closeView<P, R>(key: ViewKey<P, R>): Promise<boolean> {
        return closeView(this.windows, key);
    }

    purgeIdlePool(): number {
        return this.windows.purgeIdlePool();
    }

    inspect(): UIStackSnapshot {
        return this.windows.inspect();
    }

    dispose(): void {
        return dispose(this.windows);
    }
}

export { type UIManagerOptions } from './ui-manager-options';
