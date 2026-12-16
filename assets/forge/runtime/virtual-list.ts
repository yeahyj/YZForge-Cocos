import { indexVirtualItems, normalizeLayout, VirtualListGeometry } from './virtual-list-layout.ts';
import { resolveEmbeddedTemplate } from './virtual-list-template.ts';
import type {
    ScopeContract,
    VirtualItemKey,
    VirtualListContract,
    VirtualListHandle,
    VirtualListOptions,
    VirtualListSnapshot,
    VirtualSlotContext,
} from '../contracts';
import { assertSyncFunction, assertSyncValue, forgeInvariant } from '../core/errors.ts';
import type { RuntimeNode, VirtualListHost } from './node-host';

/** 一个可反复绑定不同数据的常驻物理槽位。 */
interface ResidentSlot<TNode extends RuntimeNode, TCellState> {
    readonly slotIndex: number; // 固定物理槽位编号。
    readonly node: TNode; // 宿主创建的实际单元节点。
    readonly cellState: TCellState; // 由 initSlot 初始化并跨记录复用的组件引用或状态。
    generation: number; // 每次重绑递增的代数，用于识别旧回调。
    scope: ScopeContract | null; // 当前这一条数据绑定的作用域。
    boundIndex: number; // 当前显示的记录索引。
    boundKey: VirtualItemKey | null; // 当前显示记录的稳定键。
}

const BASELINE_ORIGIN_BY_CONTENT = new WeakMap<RuntimeNode, { readonly x: number; readonly y: number }>();

/** 将大量数据映射到可视区附近的一组常驻节点。挂载后通过句柄设置数据和滚动位置。 */
export class VirtualListEngine<TNode extends RuntimeNode = RuntimeNode> implements VirtualListContract<TNode> {
    /** 传入用于操控节点的宿主、裁剪视口与其内容节点。模板及布局规则在 mount 时提供。 */
    constructor(
        private readonly host: VirtualListHost<TNode>,
        private readonly viewportNode: TNode,
        private readonly contentNode: TNode,
        private readonly nextFrame: () => Promise<void> = () =>
            new Promise<void>((resolve) => {
                if (host.scheduleEndOfFrame) host.scheduleEndOfFrame(resolve);
                else setTimeout(resolve, 0);
            }),
    ) {}

    /** 挂载列表并返回操作句柄。用句柄设置数据、定位记录和回收列表。 */
    mount<T, TCellState = void>(options: VirtualListOptions<T, TNode, TCellState>): VirtualListHandle<T> {
        forgeInvariant(!options.owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Cannot mount VirtualList on disposed Scope');
        assertSyncFunction(options.bindSlot, 'VirtualList.bindSlot');
        if (options.initSlot) assertSyncFunction(options.initSlot, 'VirtualList.initSlot');

        const listScope = options.owner.child('virtual-list');
        try {
            return this.mountOwned(options, listScope);
        } catch (error) {
            listScope.dispose();
            throw error;
        }
    }

    private mountOwned<T, TCellState>(
        options: VirtualListOptions<T, TNode, TCellState>,
        listScope: ScopeContract,
    ): VirtualListHandle<T> {
        const ownsScroll = () => this.host.ownsScroll?.(this.viewportNode, this.contentNode) ?? false;
        const neededKeys = new Set<VirtualItemKey>();
        const layout = normalizeLayout(options.layout);
        const horizontal = layout.direction === 'horizontal';

        const viewSize = this.host.getSize(this.viewportNode);
        let viewportMain = horizontal ? viewSize.width : viewSize.height;
        let viewportCross = horizontal ? viewSize.height : viewSize.width;
        if (viewportMain <= 0) viewportMain = 600;
        if (viewportCross <= 0) viewportCross = 800;

        // Establish stable baseline origin for Content node (immune to prior scroll offset on pooled shells!)
        this.host.setAnchor(this.contentNode, 0, 1);
        let baseline = BASELINE_ORIGIN_BY_CONTENT.get(this.contentNode);
        if (!baseline) {
            const currentPos = this.host.getPosition(this.contentNode);
            baseline = { x: currentPos.x, y: currentPos.y };
            BASELINE_ORIGIN_BY_CONTENT.set(this.contentNode, baseline);
        }
        const { x: originX, y: originY } = baseline;
        this.host.setPosition(this.contentNode, originX, originY);
        let items: T[] = [];
        let keys: VirtualItemKey[] = [];
        let keyIndexCheck = new Set<VirtualItemKey>();
        let geometry = new VirtualListGeometry(layout);
        let scrollOffset = 0;
        let visibleStartIndex = 0;
        let visibleEndIndex = -1;
        let bindCount = 0;
        let syncingPosition = false;
        const slots: ResidentSlot<TNode, TCellState>[] = [];
        const freeSlots: ResidentSlot<TNode, TCellState>[] = [];
        const activeByKey = new Map<VirtualItemKey, ResidentSlot<TNode, TCellState>>();
        let prototypeFactory: (() => TNode) | null = null;
        let readyPromise: Promise<void> = Promise.resolve();
        let warming = true;
        let windowCapacity = 0;

        if (options.source.mode === 'embedded-template') {
            const embedded = resolveEmbeddedTemplate(
                this.host,
                this.contentNode,
                options.source.templateNode,
                options.source.templateNodeName,
            );
            this.host.setActive(embedded, false);
            prototypeFactory = () => {
                const clone = this.host.cloneNode(embedded);
                this.host.setName(clone, `${this.host.getName(embedded)}_slot_${slots.length}`);
                return clone;
            };
        } else {
            const cache = options.assets;
            forgeInvariant(
                cache !== undefined,
                'FORGE_VIRTUAL_LIST_ASSETS_REQUIRED',
                'part-prefab mode requires options.assets (AssetCache)',
            );
            const prefabKey = options.source.prefab;
            const syncLease = cache.acquireSync(prefabKey, listScope);
            if (syncLease !== undefined) {
                prototypeFactory = () => this.host.instantiatePrefab(syncLease.asset);
            } else {
                readyPromise = cache.acquire(prefabKey, listScope).then(
                    (lease) => {
                        if (listScope.disposed) {
                            lease.release();
                            return;
                        }
                        prototypeFactory = () => this.host.instantiatePrefab(lease.asset);
                        reconcileWindow();
                    },
                    (error) => {
                        if (!listScope.disposed) throw error;
                    },
                );
            }
        }

        const ensureSlotCapacitySync = (needed: number) => {
            if (!prototypeFactory) return;
            while (slots.length < needed && !listScope.disposed) {
                const node = prototypeFactory();
                try {
                    this.host.setAnchor(node, 0, 1);
                    this.host.setActive(node, false);
                    this.host.appendChild(this.contentNode, node);
                    const slotIndex = slots.length;
                    const cellState = assertSyncValue(
                        options.initSlot?.(node, slotIndex),
                        'VirtualList.initSlot',
                    ) as TCellState;
                    if (listScope.disposed) {
                        this.host.destroyNode(node);
                        return;
                    }
                    const slot = {
                        slotIndex,
                        node,
                        cellState,
                        generation: 0,
                        scope: null,
                        boundIndex: -1,
                        boundKey: null,
                    };
                    slots.push(slot);
                    freeSlots.push(slot);
                } catch (error) {
                    this.host.destroyNode(node);
                    throw error;
                }
            }
        };

        const parkSlot = (slot: ResidentSlot<TNode, TCellState>) => {
            const scope = slot.scope;
            slot.scope = null;
            slot.generation++;
            if (slot.boundKey !== null) activeByKey.delete(slot.boundKey);
            slot.boundIndex = -1;
            slot.boundKey = null;
            try {
                scope?.dispose();
            } finally {
                if (!listScope.disposed) {
                    this.host.setActive(slot.node, false);
                    freeSlots.push(slot);
                }
            }
        };

        const bindItemToSlot = (slot: ResidentSlot<TNode, TCellState>, itemIndex: number, forceRebind: boolean) => {
            try {
                const itemKey = keys[itemIndex];
                const rect = geometry.itemRect(itemIndex);
                this.host.setSize(slot.node, rect.width, rect.height);
                this.host.setPosition(slot.node, rect.x, rect.y);
                if (slot.boundKey === null) this.host.setActive(slot.node, true);
                if (!forceRebind && slot.boundKey === itemKey && slot.scope !== null && !slot.scope.disposed) {
                    slot.boundIndex = itemIndex;
                    return;
                }

                const prev = slot.scope;
                slot.scope = null;
                prev?.dispose();
                const nextGen = ++slot.generation;
                const nextScope = listScope.child(`slot:${slot.slotIndex}:g${nextGen}`);
                slot.scope = nextScope;
                slot.boundIndex = itemIndex;
                slot.boundKey = itemKey;
                activeByKey.set(itemKey, slot);
                bindCount++;

                const ctx: VirtualSlotContext<T, TNode> = Object.freeze({
                    slotIndex: slot.slotIndex,
                    node: slot.node,
                    generation: nextGen,
                    scope: nextScope,
                    index: itemIndex,
                    key: itemKey,
                    data: items[itemIndex],
                });
                assertSyncValue(options.bindSlot(ctx, slot.cellState), 'VirtualList.bindSlot');
            } catch (error) {
                if (!listScope.disposed) parkSlot(slot);
                throw error;
            }
        };

        const resizeContent = () => {
            const main = Math.max(viewportMain, geometry.contentExtent);
            const cross = Math.max(viewportCross, geometry.crossExtent);
            this.host.setSize(this.contentNode, horizontal ? main : cross, horizontal ? cross : main);
        };

        const syncContentPosition = () => {
            syncingPosition = true;
            try {
                if (horizontal) {
                    this.host.setPosition(this.contentNode, originX - scrollOffset, originY);
                } else {
                    this.host.setPosition(this.contentNode, originX, originY + scrollOffset);
                }
            } finally {
                syncingPosition = false;
            }
        };
        const reconcileWindow = (forceRebindAll = false, updatedKey?: VirtualItemKey, scrollOnly = false) => {
            if (listScope.disposed || prototypeFactory === null) return;
            const maxScroll = Math.max(0, geometry.contentExtent - viewportMain);
            const clamped = Math.max(0, Math.min(maxScroll, scrollOffset));
            if (clamped !== scrollOffset) {
                scrollOffset = clamped;
                if (!scrollOnly || !ownsScroll()) syncContentPosition();
            }

            // 数据已经替换，回收或绑定某一行失败也要更新其余可见行。
            let failure: { error: unknown } | undefined;
            const park = (slot: ResidentSlot<TNode, TCellState>) => {
                try {
                    parkSlot(slot);
                } catch (error) {
                    failure ??= { error };
                }
            };
            if (items.length === 0) {
                windowCapacity = 0;
                visibleStartIndex = 0;
                visibleEndIndex = -1;
                for (const slot of activeByKey.values()) park(slot);
                if (failure) throw failure.error;
                return;
            }

            const first = geometry.firstVisibleRow(scrollOffset);
            const last = geometry.lastVisibleRow(scrollOffset + viewportMain, first);
            const startRow = Math.max(0, first - layout.overscanRows);
            const endRow = Math.min(geometry.rowCount - 1, last + layout.overscanRows);
            const startIdx = startRow * layout.columns;
            const endIdx = Math.min(items.length - 1, (endRow + 1) * layout.columns - 1);
            if (
                scrollOnly &&
                startIdx === visibleStartIndex &&
                endIdx === visibleEndIndex &&
                activeByKey.size === endIdx - startIdx + 1
            )
                return;
            visibleStartIndex = startIdx;
            visibleEndIndex = endIdx;

            if (scrollOnly) {
                for (const slot of activeByKey.values()) {
                    if (slot.boundIndex < startIdx || slot.boundIndex > endIdx) park(slot);
                }
            } else {
                neededKeys.clear();
                for (let i = startIdx; i <= endIdx; i++) neededKeys.add(keys[i]);
                for (const [key, slot] of activeByKey) if (!neededKeys.has(key)) park(slot);
            }

            windowCapacity = endIdx - startIdx + 1;
            if (!warming) ensureSlotCapacitySync(windowCapacity);

            for (let i = startIdx; i <= endIdx && !listScope.disposed; i++) {
                const k = keys[i];
                const active = activeByKey.get(k);
                if (scrollOnly && active) continue;
                const slot = active ?? freeSlots.pop();
                if (!slot) continue;
                try {
                    bindItemToSlot(slot, i, forceRebindAll || k === updatedKey);
                } catch (error) {
                    failure ??= { error };
                }
            }
            if (failure) throw failure.error;
        };

        const mainItemSize = horizontal ? layout.itemWidth : layout.itemHeight;
        const estimatedExtent = typeof mainItemSize === 'number' ? Math.max(1, mainItemSize) : 64;
        const estimatedRows = Math.ceil(viewportMain / estimatedExtent) + layout.overscanRows * 2 + 1;
        const targetWarmup = options.warmupSlots ?? estimatedRows * layout.columns;
        forgeInvariant(
            Number.isSafeInteger(targetWarmup) && targetWarmup >= 0,
            'FORGE_VIRTUAL_LIST_LAYOUT',
            'Invalid warmupSlots',
        );
        const perFrameBudget = options.maxCreatePerFrame ?? 8;
        const batchSize = perFrameBudget > 0 ? Math.max(1, Math.floor(perFrameBudget)) : Infinity;
        const warmSlots = async () => {
            if (!prototypeFactory || listScope.disposed) return;
            while (slots.length < Math.max(targetWarmup, windowCapacity) && !listScope.disposed) {
                ensureSlotCapacitySync(Math.min(Math.max(targetWarmup, windowCapacity), slots.length + batchSize));
                reconcileWindow();
                if (slots.length < Math.max(targetWarmup, windowCapacity)) await this.nextFrame();
            }
            warming = false;
            reconcileWindow();
        };

        const applyScrollPosition = (nextOffset: number, forceRebind = false) => {
            const maxScroll = Math.max(0, geometry.contentExtent - viewportMain);
            scrollOffset = Math.max(0, Math.min(maxScroll, nextOffset));
            syncContentPosition();
            reconcileWindow(forceRebind, undefined, !forceRebind);
        };

        listScope.onDispose(
            this.host.onPositionChanged(this.contentNode, (x, y) => {
                if (syncingPosition || listScope.disposed) return;
                scrollOffset = horizontal ? originX - x : y - originY;
                reconcileWindow(false, undefined, true);
            }),
        );

        if (this.host.onDrag)
            listScope.onDispose(
                this.host.onDrag(this.viewportNode, (deltaX, deltaY) => {
                    if (listScope.disposed || ownsScroll()) return;
                    const deltaMain = horizontal ? -deltaX : deltaY;
                    if (deltaMain) applyScrollPosition(scrollOffset + deltaMain);
                }),
            );

        listScope.onDispose(() => {
            for (const { node } of slots) if (!this.host.isDestroyed(node)) this.host.destroyNode(node);
            items = [];
            keys = [];
            geometry = new VirtualListGeometry(layout);
            keyIndexCheck.clear();
            neededKeys.clear();
            slots.length = 0;
            activeByKey.clear();
            freeSlots.length = 0;
            scrollOffset = 0;
            if (!this.host.isDestroyed(this.contentNode)) {
                this.host.setPosition(this.contentNode, originX, originY);
            }
        });

        readyPromise = prototypeFactory ? warmSlots() : readyPromise.then(warmSlots);
        // 预热/异步加载失败时撤销本次挂载。调用方仍可通过 whenReady 收到原始异常。
        void readyPromise.catch(() => listScope.dispose());

        return {
            get count(): number {
                return items.length;
            },

            setItems: (nextItems: readonly T[], resetScroll = false): void => {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                const previousExtent = geometry.contentExtent;
                const { nextKeys, seen } = indexVirtualItems(nextItems, options);
                const nextGeometry = new VirtualListGeometry(layout);
                nextGeometry.rebuild(nextItems);
                geometry = nextGeometry;
                items = nextItems.slice();
                keys = nextKeys;
                keyIndexCheck = seen;
                resizeContent();
                if (resetScroll) {
                    applyScrollPosition(0, true);
                } else {
                    if (geometry.contentExtent < previousExtent && ownsScroll()) {
                        const pos = this.host.getPosition(this.contentNode);
                        scrollOffset = horizontal ? originX - pos.x : pos.y - originY;
                    }
                    reconcileWindow(true);
                }
            },

            updateItem(index: number, item: T): void {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                forgeInvariant(
                    Number.isInteger(index) && index >= 0 && index < items.length,
                    'FORGE_VIRTUAL_LIST_INDEX',
                    `Out of range index ${index}`,
                );
                const prevKey = keys[index];
                const nextKey = options.keyOf(item, index);
                const changedKey = nextKey !== prevKey;
                forgeInvariant(
                    !changedKey || !keyIndexCheck.has(nextKey),
                    'FORGE_VIRTUAL_LIST_DUPLICATE_KEY',
                    'Duplicate item key: ' + nextKey,
                );
                const resized = geometry.updateHeight(index, item);
                if (changedKey) {
                    keyIndexCheck.delete(prevKey);
                    keyIndexCheck.add(nextKey);
                    keys[index] = nextKey;
                }
                items[index] = item;
                if (resized) resizeContent();
                if (changedKey || resized) {
                    reconcileWindow(false, nextKey);
                    return;
                }
                const activeSlot = activeByKey.get(nextKey);
                if (activeSlot) bindItemToSlot(activeSlot, index, true);
                // 上次绑定失败会停放槽位。同键、同高的重试仍需补齐可视区。
                else if (index >= visibleStartIndex && index <= visibleEndIndex) reconcileWindow();
            },

            scrollToOffset(offset: number): void {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                applyScrollPosition(offset);
            },

            scrollToIndex(index: number, align: 'start' | 'center' | 'end' = 'start'): void {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                forgeInvariant(
                    Number.isInteger(index) && index >= 0 && index < items.length,
                    'FORGE_VIRTUAL_LIST_INDEX',
                    `Cannot scrollToIndex(${index}) with item count ${items.length}`,
                );
                applyScrollPosition(geometry.alignedOffset(index, viewportMain, align));
            },

            setViewportSize(mainAxisSize: number, crossAxisSize?: number): void {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                forgeInvariant(mainAxisSize > 0, 'FORGE_VIRTUAL_LIST_VIEWPORT', 'Viewport size must be > 0');
                viewportMain = mainAxisSize;
                if (crossAxisSize !== undefined && crossAxisSize > 0) viewportCross = crossAxisSize;
                resizeContent();
                reconcileWindow(false);
            },

            refresh(): void {
                forgeInvariant(!listScope.disposed, 'FORGE_SCOPE_DISPOSED', 'VirtualList is disposed');
                reconcileWindow(true);
            },

            whenReady(): Promise<void> {
                return readyPromise;
            },

            inspect(): VirtualListSnapshot {
                return Object.freeze({
                    totalCount: items.length,
                    visibleStartIndex,
                    visibleEndIndex,
                    residentSlotCount: slots.length,
                    activeSlotCount: activeByKey.size,
                    parkedSlotCount: freeSlots.length,
                    scrollOffset,
                    contentExtent: geometry.contentExtent,
                    bindCount,
                    templateMode: options.source.mode,
                });
            },

            dispose(): void {
                listScope.dispose();
            },
        };
    }
}
