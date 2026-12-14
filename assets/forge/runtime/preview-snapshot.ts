import { PREVIEW } from 'cc/env';
import type {
    AssetCacheStats,
    QualityTier,
    ReadonlySignal,
    RuntimeTiming,
    ScopeSnapshot,
    UIStackEntrySnapshot,
    UIStackSnapshot,
} from '../contracts';
import type { ReactiveSnapshot, TransactionalPersistStore } from '@forge/core';
import type { ResourceSnapshot } from './asset-inspection';
import { observePlayerLogins, type PlayerSession } from './player-session.ts';
import { createPreviewDiagnostics, type ViewOwner } from './preview-diagnostics.ts';

interface PreviewSource {
    readonly now: () => number;
    readonly appScope: () => ScopeSnapshot;
    readonly uiScope: () => ScopeSnapshot;
    readonly player: ReadonlySignal<Pick<PlayerSession, 'playerId' | 'slot' | 'scope' | 'storage'> | null>;
    readonly ui: () => UIStackSnapshot;
    readonly owners: () => readonly ViewOwner[];
    readonly assets: () => AssetCacheStats;
    readonly resources: () => readonly ResourceSnapshot[];
    readonly storage: Pick<TransactionalPersistStore, 'inspect'>;
    readonly reactivity: () => ReactiveSnapshot;
    readonly platform: { os: string; platform: string; browser: boolean; native: boolean };
    readonly clock: { readonly background: boolean; readonly epoch: number };
    readonly memory: { readonly tier: QualityTier; readonly areWarmupsHalted: boolean };
}

const roles = new Set([
    'app',
    'player',
    'game',
    'ui-manager',
    'request',
    'shell',
    'visual',
    'business',
    'enter-transition',
    'exit-transition',
    'view-registrations',
    'asset-preload',
    'resource-prewarm',
    'device-profiler',
]);

// 标签可由业务任意拼接。只保留已知的框架角色与结构化的作用域编号。
function scopeInfo(scope: ScopeSnapshot, counts: { scopes: number; cleanups: number }): ScopeSnapshot {
    counts.scopes++;
    counts.cleanups += scope.cleanupCount;
    const role = scope.label.slice(scope.label.lastIndexOf('/') + 1).split(':', 1)[0];
    return {
        id: scope.id,
        label: roles.has(role) ? role : 'scope',
        disposed: scope.disposed,
        cleanupCount: scope.cleanupCount,
        inFlightCount: scope.inFlightCount,
        children: scope.children.map((child) => scopeInfo(child, counts)),
    };
}

function storageHealth(storage: PreviewSource['storage']) {
    try {
        const {
            pendingCount,
            ledgerCount,
            pendingReceiptCount,
            observedOrderCount,
            archiveSegmentCount,
            journalPending,
            miniGame,
        } = storage.inspect();
        return {
            state: journalPending ? 'journal' : pendingReceiptCount ? 'unconfirmed' : pendingCount ? 'pending' : 'idle',
            pendingCount,
            ledgerCount,
            pendingReceiptCount,
            observedOrderCount,
            archiveSegmentCount,
            journalPending,
            miniGame: miniGame && {
                keyCount: miniGame.keyCount,
                usedBytes: miniGame.usedBytes,
                indexScans: miniGame.indexScans,
                budgetBytes: miniGame.budgetBytes,
            },
        };
    } catch {
        return { state: 'unavailable' };
    }
}

// LRU 和耗时可能跨登录保留。只保留会话内的数字指纹，碰撞时宁可额外隐藏一个技术标识。
class PrivateNames {
    private readonly hashes = new Set<number>();
    private readonly seed = Math.trunc(Math.random() * 0x7fffffff);
    private maxLength = 0;

    add(value: string) {
        if (this.hashes.size >= 128 || !/^[a-zA-Z0-9_./-]{1,96}$/.test(value)) return;
        let hash = this.seed;
        for (const ch of value.toLowerCase()) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
        this.hashes.add(hash);
        this.maxLength = Math.max(this.maxLength, value.length);
    }

    hidden(id: string) {
        if (this.hashes.size >= 128 || /\d{7}|password|token|secret|credential/i.test(id)) return true;
        if (!this.hashes.size) return false;
        const text = id.toLowerCase();
        for (let start = 0; start < text.length; start++) {
            let hash = this.seed;
            for (let i = start; i < text.length && i - start < this.maxLength; i++) {
                hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
                if (!this.hashes.has(hash)) continue;
                // 一、两位短名只匹配完整分段，以免单字母遮蔽无关视图。
                if (
                    i - start >= 2 ||
                    ((!start || /[./_-]/.test(text[start - 1])) &&
                        (i + 1 === text.length || /[./_-]/.test(text[i + 1])))
                )
                    return true;
            }
        }
        return false;
    }

    safeId(id: string): boolean {
        return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(id) && !this.hidden(id);
    }

    clear() {
        this.hashes.clear();
    }
}

function identifiers(privateNames: PrivateNames) {
    const aliases = new Map<string, string>();
    const alias = (id: string) => {
        if (!aliases.has(id)) aliases.set(id, '#' + (aliases.size + 1));
        return aliases.get(id)!;
    };
    const format = (id: string, resource: boolean) => {
        const shortKey = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,95}$/.test(id);
        const qualifiedKey = resource && id.length <= 96 && /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(id);
        return (shortKey || qualifiedKey) && !privateNames.hidden(id) ? id : alias(id);
    };
    return {
        name: (id: string) => format(id, false),
        asset: (id: string) => format(id, true),
        item: (id: string) => (privateNames.safeId(id) ? id : alias(id)),
    };
}

function timings(records: readonly RuntimeTiming[] | undefined, name: (key: string) => string) {
    return (
        records?.slice(-128).map(({ kind, key, cache, outcome, startedAtMs, durationMs, phases }) => ({
            kind,
            key: name(key),
            cache,
            outcome,
            startedAtMs,
            durationMs,
            phases: phases.map(({ phase, elapsedMs }) => ({ phase, elapsedMs })),
        })) ?? []
    );
}

function windowInfo(input: UIStackSnapshot, name: (key: string) => string) {
    const window = ({
        instanceId,
        viewId,
        layer,
        overlayKind,
        state,
        inputLocked,
        modal,
        timestamps,
    }: UIStackEntrySnapshot) => ({
        instanceId,
        viewId: name(viewId),
        layer,
        overlayKind,
        state,
        inputLocked,
        modal,
        timestamps: {
            requestedAtMs: timestamps.requestedAtMs,
            preparedAtMs: timestamps.preparedAtMs,
            mountedAtMs: timestamps.mountedAtMs,
            interactiveAtMs: timestamps.interactiveAtMs,
            closingAtMs: timestamps.closingAtMs,
        },
    });
    const ui = {
        scene: input.scene && window(input.scene),
        pendingScene: input.pendingScene && window(input.pendingScene),
        pages: input.pages.map(window),
        popups: input.popups.map(window),
        overlays: input.overlays.map(window),
        queuedPopups: input.queuedPopups,
        pooledViews: input.pooledViews.map(name),
        timings: timings(input.timings, name),
    };
    const windows = [ui.scene, ui.pendingScene, ...ui.pages, ...ui.popups, ...ui.overlays].filter(
        (item): item is NonNullable<typeof item> => !!item,
    );
    const topFirst = windows.reverse();
    const inputState = {
        focused: topFirst.find((item) => item.state === 'active' && !item.inputLocked)?.instanceId ?? null,
        locked: windows.filter((item) => item.inputLocked).map((item) => item.instanceId),
        modal: windows.filter((item) => item.modal && item.state !== 'preparing').map((item) => item.instanceId),
        total: windows.length,
    };
    return { ...ui, input: inputState };
}

function cacheInfo(input: AssetCacheStats, name: (key: string) => string) {
    const {
        residentBytes,
        residentCount,
        activeLeaseCount,
        inFlightCount,
        runningCount,
        queuedCount,
        lruCount,
        lruBytes,
        maxLruBytes,
        peakBytes,
        syncHits,
        syncMisses,
        deduplicatedLoads,
        evictions,
        reloadsAfterEviction,
    } = input;
    return {
        residentBytes,
        residentCount,
        activeLeaseCount,
        inFlightCount,
        runningCount,
        queuedCount,
        lruCount,
        lruBytes,
        maxLruBytes,
        peakBytes,
        syncHits,
        syncMisses,
        deduplicatedLoads,
        evictions,
        reloadsAfterEviction,
        timings: timings(input.timings, name),
    };
}

function resourceInfo(all: readonly ResourceSnapshot[], { name, asset }: ReturnType<typeof identifiers>) {
    const limit = 512;
    const items = all
        .slice(0, limit)
        .map(({ id, bundle, type, state, byteSize, elapsedMs, activeLeases, waiters, owners, dependencies }) => ({
            id: asset(id),
            bundle: name(bundle),
            type,
            state,
            byteSize,
            elapsedMs,
            activeLeases,
            waiters,
            owners: owners.slice(0, 64).map(({ id, leases, waiters }) => ({ id, leases, waiters })),
            dependencies: dependencies.slice(0, 64).map(asset),
            truncated: owners.length > 64 || dependencies.length > 64,
        }));
    return { count: all.length, items, truncated: items.length < all.length || items.some((item) => item.truncated) };
}

interface Point {
    readonly atMs: number;
    readonly counts: Readonly<Record<string, number>>;
}

/** 预览端采样器。每帧只写固定大小的环形缓冲，诊断树和引用关系仅在拉取快照时创建。 */
class PreviewMonitor {
    private readonly frames = new Float32Array(180);
    private frameCount = 0;
    private last?: number;
    private readonly startedAt: number;
    private readonly history: Point[] = [];
    private readonly probes = new Map<string, () => unknown>();
    private readonly privateNames = new PrivateNames();
    private readonly offPlayer: () => void;
    readonly diagnostics: ReturnType<typeof createPreviewDiagnostics>;

    constructor(private readonly source: PreviewSource) {
        this.startedAt = source.now();
        this.diagnostics = createPreviewDiagnostics(source.now, this.startedAt);
        this.offPlayer = observePlayerLogins(source.player, (player) => {
            this.privateNames.add(player.playerId);
            if (player.slot !== 'default') this.privateNames.add(player.slot);
        });
    }

    /** 用窗口栈的原始键判断回放条件，仅向外返回布尔结果。 */
    matchesView(id: string, action: 'view' | 'absent'): boolean {
        const ui = this.source.ui();
        const entries = [ui.scene, ui.pendingScene, ...ui.pages, ...ui.popups, ...ui.overlays];
        if (action === 'absent') return !entries.some((item) => item?.viewId === id);
        return entries.some((item) => item?.viewId === id && item.state === 'active' && !item.inputLocked);
    }

    /** 控件名也遵循和技术标识相同的脱敏规则。 */
    controlName(name: string): string | null {
        return /^(btn|lbl|txt)_[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) && !this.privateNames.hidden(name) ? name : null;
    }

    /** 录制、导出和运行中的诊断共用同一份技术标识脱敏规则。 */
    safeId(id: string): boolean {
        return this.privateNames.safeId(id);
    }

    /** 时钟重置或挂起后，下次绘制只建立新起点。 */
    resetFrame(): void {
        this.last = undefined;
    }

    /** 记录实际绘制间隔。 */
    recordFrame(): void {
        if (this.source.clock.background) return this.resetFrame();
        const now = this.source.now();
        if (this.last !== undefined && now > this.last)
            this.frames[this.frameCount++ % this.frames.length] = now - this.last;
        this.last = now;
    }

    /** 自定义断言只由回放按需执行，快照不执行任何业务回调。 */
    probe(key: string, read: () => unknown): () => void {
        this.probes.set(key, read);
        return () => {
            if (this.probes.get(key) === read) this.probes.delete(key);
        };
    }

    /** 回放只获得匹配结果，不导出信号值。 */
    matchesSignal(name: string, expected: unknown): boolean {
        if (!['number', 'boolean', 'string'].includes(typeof expected)) return false;
        try {
            const values = this.probes.get('signals')?.();
            return (
                typeof values === 'object' &&
                values !== null &&
                Object.prototype.hasOwnProperty.call(values, name) &&
                (values as Record<string, unknown>)[name] === expected
            );
        } catch {
            return false;
        }
    }

    private frameStats() {
        const n = Math.min(this.frameCount, this.frames.length);
        const samples = Array.from(
            { length: n },
            (_, i) => Math.round(this.frames[(this.frameCount - n + i) % this.frames.length] * 10) / 10,
        );
        const elapsed = samples.reduce((a, b) => a + b, 0);
        const sorted = samples.slice().sort((a, b) => a - b);
        const at = (q: number) => sorted[Math.ceil(n * q) - 1] ?? 0;
        return {
            frames: this.frameCount,
            samples,
            fps: elapsed ? Math.round((1000 * n) / elapsed) : 0,
            p50Ms: at(0.5),
            p95Ms: at(0.95),
            p99Ms: at(0.99),
            maxMs: at(1),
        };
    }

    /** 每秒最多保存一个汇总点，上限 60 个，不保留历史快照或玩家资料。 */
    private growth(atMs: number, counts: Point['counts']) {
        const previous = this.history[this.history.length - 1];
        if (!previous || atMs - previous.atMs >= 1000) {
            if (this.history.length === 60) this.history.shift();
            this.history.push(Object.freeze({ atMs, counts: Object.freeze({ ...counts }) }));
        }
        const start = this.history[0];
        const delta = Object.fromEntries(Object.keys(counts).map((key) => [key, counts[key] - start.counts[key]]));
        return { sinceMs: atMs - start.atMs, delta, samples: this.history.slice() };
    }

    /** 只导出技术标识、有限计数和引用结构，省略标识符原文、参数、存档内容、资源路径及业务探针。 */
    snapshot() {
        const data = this.source;
        const current = data.player.peek();
        const ids = identifiers(this.privateNames);
        const atMs = Math.max(0, Math.round(data.now() - this.startedAt));
        const totals = { scopes: 0, cleanups: 0 };
        const scopes = [scopeInfo(data.appScope(), totals), scopeInfo(data.uiScope(), totals)];
        const stack = data.ui(),
            stats = data.assets(),
            records = data.resources();
        const ui = windowInfo(stack, ids.name);
        const assets = cacheInfo(stats, ids.asset);
        const resources = resourceInfo(records, ids);
        const { effects, computed, subscriptions, edges, truncated } = data.reactivity();
        const reactivity = {
            effects,
            computed,
            subscriptions,
            edges: edges.map(({ source, target, kind }) => ({ source, target, kind })),
            truncated,
        };
        const storage = storageHealth(data.storage);
        const player = current
            ? {
                  scopeId: current.scope.id,
                  slot: current.slot === 'default' ? 'default' : 'custom',
                  storage: storageHealth(current.storage),
              }
            : null;
        const counts = {
            ...totals,
            tasks: scopes[0].inFlightCount + scopes[1].inFlightCount,
            windows: ui.input.total,
            locked: ui.input.locked.length,
            pools: ui.pooledViews.length,
            leases: assets.activeLeaseCount,
            loads: assets.inFlightCount,
            residentBytes: assets.residentBytes ?? 0,
            effects,
            computed,
            subscriptions,
        };
        const { os, platform, browser, native } = data.platform;
        return {
            schema: 'forge/inspect/v1',
            app: {
                scopeId: scopes[0].id,
                uptimeMs: atMs,
                background: data.clock.background,
                clockEpoch: data.clock.epoch,
                tier: data.memory.tier,
                warmupsHalted: data.memory.areWarmupsHalted,
            },
            player,
            platform: { os, platform, browser, native },
            frame: this.frameStats(),
            counts,
            growth: this.growth(atMs, counts),
            diagnostics: this.diagnostics.report(stack, scopes, records, data.owners(), counts, ids, [
                ...(stack.timings ?? []),
                ...(stats.timings ?? []),
            ]),
            ui,
            assets,
            resources,
            scopes,
            reactivity,
            storage,
            probes: { count: this.probes.size },
        };
    }

    /** 释放所有业务回调和汇总历史。 */
    dispose(): void {
        this.offPlayer();
        this.diagnostics.clear();
        this.privateNames.clear();
        this.history.length = 0;
        this.probes.clear();
    }
}

export type { PreviewMonitor };

export function createPreviewMonitor(source: PreviewSource) {
    if (!PREVIEW) throw Error('Preview required');
    return new PreviewMonitor(source);
}
