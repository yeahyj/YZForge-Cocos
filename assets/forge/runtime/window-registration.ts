import type { Disposable, ReadonlySignal, UILayer, UIStackSnapshot, ViewDescriptor } from '../contracts';
import { forgeInvariant } from '../core/errors';
import type { RuntimeNode } from './node-host';
import type { WindowStackState } from './window-stack-state';

export function stack<TNode extends RuntimeNode>(stack: WindowStackState<TNode>): ReadonlySignal<UIStackSnapshot> {
    return stack.stackSig;
}

export function register<TNode extends RuntimeNode, P, R, L extends UILayer>(
    stack: WindowStackState<TNode>,
    descriptor: ViewDescriptor<P, R, L, TNode>,
): Disposable {
    forgeInvariant(!stack.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
    forgeInvariant(
        !stack.descriptors.has(descriptor.key.id),
        'FORGE_UI_DUPLICATE_VIEW',
        `View "${descriptor.key.id}" is already registered`,
    );
    stack.descriptors.set(descriptor.key.id, descriptor as unknown as ViewDescriptor<unknown, unknown, UILayer, TNode>);
    return {
        dispose: () => {
            if (stack.descriptors.get(descriptor.key.id) === (descriptor as unknown)) {
                stack.descriptors.delete(descriptor.key.id);
            }
        },
    };
}

export function registerBundleLoader<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
    viewIdPrefix: string,
    loader: () => Promise<void>,
): Disposable {
    forgeInvariant(!stack.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
    forgeInvariant(viewIdPrefix.length > 0, 'FORGE_UI_BUNDLE_PREFIX_INVALID', 'viewIdPrefix must be non-empty');
    stack.bundleLoaders.set(viewIdPrefix, loader);
    return {
        dispose: () => {
            if (stack.bundleLoaders.get(viewIdPrefix) === loader) {
                stack.bundleLoaders.delete(viewIdPrefix);
            }
        },
    };
}

export function findBundleLoader<TNode extends RuntimeNode>(
    stack: WindowStackState<TNode>,
    viewId: string,
): { readonly prefix: string; readonly loader: () => Promise<void> } | null {
    let bestPrefix = '';
    let bestLoader: (() => Promise<void>) | null = null;
    for (const [prefix, loader] of Array.from(stack.bundleLoaders.entries())) {
        if (viewId.startsWith(prefix) && prefix.length > bestPrefix.length) {
            bestPrefix = prefix;
            bestLoader = loader;
        }
    }
    return bestLoader ? { prefix: bestPrefix, loader: bestLoader } : null;
}
