import type {
    Disposable,
    ScopeContract,
    UILayer,
    UIStackEntrySnapshot,
    UIStackSnapshot,
    ViewDescriptor,
} from '../contracts';

import { Scope } from '../core/scope';
import { signal } from '../core/signals';

import type { ViewRegistration, ActiveViewRecord, PooledViewEntry } from './ui-manager-types';

import type { RuntimeNode } from './node-host';
import { OVERLAY_ORDER, type UIManagerOptions } from './ui-manager-options';
import { forgeInvariant } from '../core/errors';
import { PopupQueue } from './window-popup-queue';
import { beginTwoPhaseClose } from './window-closing';

function toEntrySnapshot<TNode extends RuntimeNode>(
    rec: ActiveViewRecord<unknown, unknown, TNode>,
): UIStackEntrySnapshot {
    return Object.freeze({
        instanceId: rec.instanceId,
        viewId: rec.descriptor.key.id,
        layer: rec.descriptor.key.layer,
        ...(rec.descriptor.overlayKind ? { overlayKind: rec.descriptor.overlayKind } : {}),
        state: rec.state,
        inputLocked: rec.inputLocked,
        modal: rec.modal,
        timestamps: Object.freeze({ ...rec.timestamps }),
    });
}

export class WindowStackState<TNode extends RuntimeNode = RuntimeNode> {
    readonly rootScope = new Scope('ui-manager');

    readonly layerRoots: Readonly<Record<UILayer, TNode>>;

    readonly descriptors = new Map<string, ViewRegistration<TNode>>();

    readonly bundleLoaders = new Map<string, () => Promise<void>>();

    readonly inFlightBundleLoads = new Map<string, Promise<void>>();

    readonly idlePool = new Map<string, PooledViewEntry<TNode>>();

    private activeScene: ActiveViewRecord<unknown, unknown, TNode> | null = null;
    private candidateScene: ActiveViewRecord<unknown, unknown, TNode> | null = null;

    readonly pageStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly popupStack: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly overlayList: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];

    readonly preparing = new Map<
        number,
        { entry: UIStackEntrySnapshot; scope: Scope; registration?: ViewRegistration<TNode> }
    >();

    readonly popupQueue: PopupQueue<TNode> = new PopupQueue(this);

    nextInstanceId = 0;

    readonly defaultExitTimeoutMs: number;

    readonly stackSig;

    readonly detachLowMemory: () => void;

    disposed = false;

    constructor(public readonly opts: UIManagerOptions<TNode>) {
        this.defaultExitTimeoutMs = opts.defaultExitTimeoutMs ?? 2000;

        const makeLayer = (name: string) => opts.host.createFullscreenChild(opts.rootNode, `Layer_${name}`);

        this.layerRoots = Object.freeze({
            scene: makeLayer('Scene'),
            page: makeLayer('Page'),
            popup: makeLayer('Popup'),
            overlay: makeLayer('Overlay'),
        });

        this.stackSig = signal<UIStackSnapshot>(this.buildSnapshot());
        this.detachLowMemory = opts.assets.onLowMemorySubscribe(() => {
            this.purgeIdlePool();
        });
    }

    startRequest(key: { id: string; layer: UILayer }, owner?: ScopeContract) {
        const superseded =
            key.layer === 'scene' || key.layer === 'page'
                ? Array.from(this.preparing.values()).filter((request) => request.entry.layer === key.layer)
                : [];
        const previousCandidate = key.layer === 'scene' ? this.candidateScene : null;
        const id = ++this.nextInstanceId;
        const scope = this.rootScope.child('request:' + id);
        const requestedAtMs = this.opts.clock.deviceNowMs();
        const registration = this.descriptors.get(key.id);
        const descriptor = registration?.descriptor;
        this.preparing.set(id, {
            scope,
            registration,
            entry: Object.freeze({
                instanceId: id,
                viewId: key.id,
                layer: key.layer,
                overlayKind: descriptor?.overlayKind,
                state: 'preparing',
                inputLocked: true,
                modal: descriptor?.modal ?? (key.layer === 'popup' || descriptor?.overlayKind === 'loading'),
                timestamps: Object.freeze({ requestedAtMs }),
            }),
        });
        const cancelled = new Promise<{ status: 'cancelled' }>((resolve) => {
            scope.onDispose(() => {
                if (this.preparing.delete(id)) {
                    resolve({ status: 'cancelled' });
                    this.publishStack();
                }
            });
        });
        const detach = owner?.onDispose(() => scope.dispose());
        for (const request of superseded) request.scope.dispose();
        if (previousCandidate) void beginTwoPhaseClose(this, previousCandidate, { status: 'cancelled' }, true);
        this.publishStack();
        return {
            id,
            scope,
            requestedAtMs,
            cancelled,
            finish: () => {
                const pending = this.preparing.delete(id);
                detach?.();
                scope.dispose();
                if (pending) this.publishStack();
            },
        };
    }

    markEntered(record: ActiveViewRecord<unknown, unknown, TNode>): boolean {
        record.entered = true;
        if (record.state !== 'entering' || record.businessScope.disposed) return false;
        record.state = 'active';
        record.timestamps.interactiveAtMs = this.opts.clock.deviceNowMs();
        if (record === this.candidateScene) {
            const previous = this.activeScene;
            this.activeScene = record;
            this.candidateScene = null;
            if (previous) void beginTwoPhaseClose(this, previous, { status: 'cancelled' }, true);
        }
        this.updateInput();
        this.publishStack();
        return true;
    }

    markClosing<P, R>(record: ActiveViewRecord<P, R, TNode>): void {
        record.state = 'closing';
        record.inputLocked = true;
        record.timestamps.closingAtMs = this.opts.clock.deviceNowMs();
    }
    register<P, R, L extends UILayer, Data = unknown>(descriptor: ViewDescriptor<P, R, L, TNode, Data>): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        forgeInvariant(
            !this.descriptors.has(descriptor.key.id),
            'FORGE_UI_DUPLICATE_VIEW',
            `View "${descriptor.key.id}" is already registered`,
        );
        const id = descriptor.key.id;
        const registration = { descriptor: descriptor as unknown as ViewDescriptor<unknown, unknown, UILayer, TNode> };
        this.descriptors.set(id, registration);
        return {
            dispose: () => {
                if (this.descriptors.get(id) !== registration) return;
                this.descriptors.delete(id);
                const idle = this.idlePool.get(id);
                if (idle) {
                    this.idlePool.delete(id);
                    try {
                        if (!this.opts.host.isDestroyed(idle.node)) this.opts.host.destroyNode(idle.node);
                    } finally {
                        idle.shellScope.dispose();
                    }
                }
                for (const pending of this.preparing.values())
                    if (pending.registration === registration) pending.scope.dispose();
                for (const record of this.allActiveRecords()) {
                    if (record.registration === registration)
                        void beginTwoPhaseClose(this, record, { status: 'cancelled' });
                }
            },
        };
    }

    registerBundleLoader(viewIdPrefix: string, loader: () => Promise<void>): Disposable {
        forgeInvariant(!this.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        forgeInvariant(viewIdPrefix.length > 0, 'FORGE_UI_BUNDLE_PREFIX_INVALID', 'viewIdPrefix must be non-empty');
        this.bundleLoaders.set(viewIdPrefix, loader);
        return {
            dispose: () => {
                if (this.bundleLoaders.get(viewIdPrefix) === loader) {
                    this.bundleLoaders.delete(viewIdPrefix);
                }
            },
        };
    }

    findBundleLoader(viewId: string): { readonly prefix: string; readonly loader: () => Promise<void> } | null {
        let bestPrefix = '';
        let bestLoader: (() => Promise<void>) | null = null;
        for (const [prefix, loader] of Array.from(this.bundleLoaders.entries())) {
            if (viewId.startsWith(prefix) && prefix.length > bestPrefix.length) {
                bestPrefix = prefix;
                bestLoader = loader;
            }
        }
        return bestLoader ? { prefix: bestPrefix, loader: bestLoader } : null;
    }

    insertIntoLayer(record: ActiveViewRecord<unknown, unknown, TNode>): void {
        this.preparing.delete(record.instanceId);
        const layer = record.descriptor.key.layer;
        if (layer === 'scene') {
            this.candidateScene = record;
            return;
        }

        if (layer === 'page') {
            const prevTop = this.pageStack[this.pageStack.length - 1];
            this.pageStack.push(record);
            if (prevTop && (prevTop.state === 'active' || prevTop.state === 'entering')) {
                prevTop.state = 'suspended';
                prevTop.inputLocked = true;
                this.opts.host.setInputBlocked(prevTop.node, true);
                this.opts.host.setActive(prevTop.node, false);
                prevTop.view.onSuspend?.();
            }
            return;
        }

        if (layer === 'popup') {
            const prevPopup = this.popupStack[this.popupStack.length - 1];
            if (prevPopup && record.modal) {
                prevPopup.inputLocked = true;
                this.opts.host.setInputBlocked(prevPopup.node, true);
            }
            this.popupStack.push(record);
            return;
        }

        // Overlay layer sorted by `guide (10) < toast (20) < loading (30)`
        this.overlayList.push(record);
        this.overlayList.sort((a, b) => {
            const rankA = OVERLAY_ORDER[a.descriptor.overlayKind ?? 'toast'];
            const rankB = OVERLAY_ORDER[b.descriptor.overlayKind ?? 'toast'];
            return rankA - rankB || a.instanceId - b.instanceId;
        });
        let siblingCursor = 0;
        for (let i = 0; i < this.overlayList.length; i++) {
            const item = this.overlayList[i];
            if (item.blockerNode) {
                this.opts.host.setSiblingIndex(item.blockerNode, siblingCursor++);
            }
            this.opts.host.setSiblingIndex(item.node, siblingCursor++);
        }
    }

    removeFromLayer(record: ActiveViewRecord<unknown, unknown, TNode>): void {
        const layer = record.descriptor.key.layer;
        if (layer === 'scene') {
            if (this.candidateScene === record) this.candidateScene = null;
            if (this.activeScene === record) this.activeScene = null;
            return;
        }

        if (layer === 'page') {
            const idx = this.pageStack.indexOf(record);
            if (idx >= 0) this.pageStack.splice(idx, 1);
            const newTop = this.pageStack[this.pageStack.length - 1];
            if (newTop && newTop.state === 'suspended') {
                newTop.state = newTop.entered ? 'active' : 'entering';
                this.opts.host.setActive(newTop.node, true);
                this.updateInput();
                newTop.view.onResume?.();
            }
            return;
        }

        if (layer === 'popup') {
            const idx = this.popupStack.indexOf(record);
            if (idx >= 0) this.popupStack.splice(idx, 1);
            this.updateInput();
            return;
        }

        const idx = this.overlayList.indexOf(record);
        if (idx >= 0) this.overlayList.splice(idx, 1);
        this.updateInput();
    }

    purgeIdlePool(): number {
        const count = this.idlePool.size;
        for (const entry of Array.from(this.idlePool.values())) {
            if (!this.opts.host.isDestroyed(entry.node)) {
                this.opts.host.destroyNode(entry.node);
            }
            entry.shellScope.dispose();
        }
        this.idlePool.clear();
        this.publishStack();
        return count;
    }

    allActiveRecords(): Array<ActiveViewRecord<unknown, unknown, TNode>> {
        const list: Array<ActiveViewRecord<unknown, unknown, TNode>> = [];
        if (this.activeScene) list.push(this.activeScene);
        if (this.candidateScene) list.push(this.candidateScene);
        for (let i = 0; i < this.pageStack.length; i++) list.push(this.pageStack[i]);
        for (let i = 0; i < this.popupStack.length; i++) list.push(this.popupStack[i]);
        for (let i = 0; i < this.overlayList.length; i++) list.push(this.overlayList[i]);
        return list;
    }

    updateInput(): void {
        const records = this.allActiveRecords();
        let blocked = false;
        for (let i = records.length - 1; i >= 0; i--) {
            const record = records[i];
            const locked = blocked || record.state !== 'active';
            if (locked !== record.inputLocked) {
                record.inputLocked = locked;
                this.opts.host.setInputBlocked(record.node, locked);
            }
            if (record.modal || record === this.candidateScene) blocked = true;
        }
    }

    buildSnapshot(): UIStackSnapshot {
        const pending = Array.from(this.preparing.values(), (request) => request.entry);
        const preparing = (layer: UIStackEntrySnapshot['layer']) => pending.filter((entry) => entry.layer === layer);
        return Object.freeze({
            scene: this.activeScene ? toEntrySnapshot(this.activeScene) : null,
            pendingScene: preparing('scene')[0] ?? (this.candidateScene ? toEntrySnapshot(this.candidateScene) : null),
            pages: Object.freeze(this.pageStack.map((r) => toEntrySnapshot(r)).concat(preparing('page'))),
            popups: Object.freeze(this.popupStack.map((r) => toEntrySnapshot(r)).concat(preparing('popup'))),
            overlays: Object.freeze(this.overlayList.map((r) => toEntrySnapshot(r)).concat(preparing('overlay'))),
            queuedPopups: this.popupQueue.size,
            pooledViews: Object.freeze(Array.from(this.idlePool.keys())),
        });
    }

    publishStack(): void {
        if (!this.disposed) {
            this.stackSig.set(this.buildSnapshot());
        }
    }

    inspect(): UIStackSnapshot {
        const snapshot = this.buildSnapshot();
        return this.opts.telemetry?.enabled
            ? Object.freeze({ ...snapshot, timings: this.opts.telemetry.inspect('ui') })
            : snapshot;
    }
}
