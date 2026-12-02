import type { UILayer, UIStackSnapshot, ViewDescriptor } from '../contracts';

import { Scope } from '../core/scope';
import { signal } from '../core/signals';

import type { ActiveViewRecord, PooledViewEntry, QueuedPopupTask } from './ui-manager-types';

import type { RuntimeNode } from './node-host';
import { type UIManagerOptions } from './ui-manager-options';
import * as windowLayers from './window-layers';

export class WindowStackState<TNode extends RuntimeNode = RuntimeNode> {
    readonly rootScope = new Scope('ui-manager');

    readonly layerRoots: Readonly<Record<UILayer, TNode>>;

    readonly descriptors = new Map<string, ViewDescriptor<unknown, unknown, UILayer, TNode>>();

    readonly bundleLoaders = new Map<string, () => Promise<void>>();

    readonly inFlightBundleLoads = new Map<string, Promise<void>>();

    readonly idlePool = new Map<string, PooledViewEntry<TNode>>();

    activeScene: ActiveViewRecord<unknown, unknown, TNode> | null = null;

    readonly pageStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly popupStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly overlayList: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly popupQueue: QueuedPopupTask[] = [];

    pumpingQueue = false;

    nextInstanceId = 0;

    nextQueueSeq = 0;

    readonly defaultExitTimeoutMs: number;

    readonly stackSig;

    readonly detachLowMemory: () => void;

    disposed = false;

    constructor(
        public readonly opts: UIManagerOptions<TNode>,
        readonly onPopupClosed: () => void,
    ) {
        this.defaultExitTimeoutMs = opts.defaultExitTimeoutMs ?? 2000;

        const makeLayer = (name: string): TNode => {
            const n = opts.host.createNode(`Layer_${name}`);
            const rootSize = opts.host.getSize(opts.rootNode);
            opts.host.setSize(n, rootSize.width, rootSize.height);
            opts.host.appendChild(opts.rootNode, n);
            return n;
        };

        this.layerRoots = Object.freeze({
            scene: makeLayer('Scene'),
            page: makeLayer('Page'),
            popup: makeLayer('Popup'),
            overlay: makeLayer('Overlay'),
        });

        this.stackSig = signal<UIStackSnapshot>(windowLayers.buildSnapshot(this));
        this.detachLowMemory = opts.assets.onLowMemorySubscribe(() => {
            windowLayers.purgeIdlePool(this);
        });
    }
}
