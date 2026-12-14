import { PREVIEW } from 'cc/env';
import type { ScopeSnapshot } from '../contracts';
import type { PreviewMonitor } from './preview-snapshot';
import type { ControlAddress } from './preview-controls';

export type PanelSnapshot = ReturnType<PreviewMonitor['snapshot']>;
export type PanelBaseline = { atMs: number; counts: Readonly<Record<string, number>> };
export type PanelRow = [string, string | number, string, string];
export type RecordedStep = { view: string } | { click: ControlAddress };

/** 只把脱敏快照转成展示数据，不持有窗口或业务实例。 */
export function createViews(steps: RecordedStep[], getBaseline: () => PanelBaseline | undefined) {
    if (!PREVIEW) throw Error('Preview required');
    const views = (s: PanelSnapshot) =>
        [s.ui.scene, s.ui.pendingScene, ...s.ui.pages, ...s.ui.popups, ...s.ui.overlays].filter(
            (view): view is NonNullable<typeof view> => !!view,
        );
    const top = (s: PanelSnapshot) => views(s).find((w) => w.instanceId === s.ui.input.focused)?.viewId;
    const ownerName = (h: PanelSnapshot['diagnostics']['holdings'][number]) =>
        h.view + (h.instance ? ' #' + h.instance : ' · 闲置池');
    const bytes = (n: number) =>
        Math.abs(n) >= 1048576
            ? (n / 1048576).toFixed(1) + ' MiB'
            : Math.abs(n) >= 1024
              ? (n / 1024).toFixed(1) + ' KiB'
              : n + ' B';
    const roles = {
        scopes: '作用域',
        cleanups: '清理回调',
        tasks: '异步任务',
        windows: '窗口',
        locked: '输入锁',
        pools: '闲置窗口',
        leases: '资源租约',
        loads: '在途加载',
        residentBytes: '驻留估值',
        effects: '副作用',
        computed: '派生节点',
        subscriptions: '显式订阅',
    };
    const statuses: Record<string, string> = {
        idle: '空闲',
        journal: '待回放日志',
        unconfirmed: '待确认收据',
        pending: '待写入',
        unavailable: '读取失败',
    };
    const row = (label: string, value: string | number, description = '', tone = ''): PanelRow => [
        label,
        value,
        description,
        tone,
    ];
    function storageRow(title: string, s: PanelSnapshot['storage']) {
        return row(
            title,
            statuses[s.state],
            s.state === 'unavailable'
                ? '请检查存储后端'
                : '普通键待写 ' +
                      s.pendingCount +
                      '  ·  账本 ' +
                      s.ledgerCount +
                      '  ·  待确认 ' +
                      s.pendingReceiptCount +
                      '\n归档段 ' +
                      s.archiveSegmentCount +
                      '  ·  订单订阅 ' +
                      s.observedOrderCount +
                      '  ·  日志 ' +
                      (s.journalPending ? '待回放' : '已清空'),
            s.state === 'idle' ? 'good' : 'warn',
        );
    }
    const tabs: Record<string, (s: PanelSnapshot) => PanelRow[] | string> = {
        总览(s) {
            const baseline = getBaseline();
            const scope = s.player
                ? '登录作用域 #' + s.player.scopeId + '  ·  ' + (s.player.slot === 'custom' ? '自定义槽' : '默认槽')
                : '未登录';
            const source = baseline ?? s.growth.samples[0];
            const seconds = ((s.app.uptimeMs - source.atMs) / 1000).toFixed(1);
            return [
                row(
                    '应用 #' + s.app.scopeId,
                    s.app.background ? '后台' : '前台',
                    scope +
                        '\n' +
                        s.platform.os +
                        '  ·  ' +
                        s.platform.platform +
                        '  ·  ' +
                        s.app.tier +
                        '  ·  ' +
                        (s.app.warmupsHalted ? '预热暂停' : '可预热'),
                ),
                row(
                    '当前输入',
                    top(s) ?? '无',
                    s.ui.input.locked.length + ' 个窗口锁定  ·  ' + s.ui.queuedPopups + ' 个弹窗排队',
                ),
                row(baseline ? '固定基线' : '滚动基线', seconds + ' s', '下方为当前值及相对基线的变化'),
                ...s.diagnostics.issues.map((i) => row(i.subject ?? '运行时', i.code, i.message, 'warn')),
                ...Object.entries(roles).map(([key, title]) => {
                    const current = s.counts[key as keyof typeof s.counts],
                        d = current - source.counts[key];
                    const show = (value: number) => (key === 'residentBytes' ? bytes(value) : value);
                    return row(
                        title,
                        show(current) + (d === 0 ? '  (±0)' : '  (' + (d > 0 ? '+' : '') + show(d) + ')'),
                        '',
                        d > 0 ? 'warn' : d < 0 ? 'good' : '',
                    );
                }),
            ];
        },
        窗口: (s) => [
            row(
                '输入焦点',
                top(s) ?? '无',
                '模态窗口 ' +
                    (s.ui.input.modal.map((id) => '#' + id).join('、') || '无') +
                    '  ·  排队 ' +
                    s.ui.queuedPopups,
            ),
            ...views(s)
                .reverse()
                .map((w) =>
                    row(
                        '#' + w.instanceId + ' ' + w.viewId,
                        w.inputLocked ? '已锁定' : '已解锁',
                        w.layer +
                            '  ·  ' +
                            w.state +
                            (w.modal ? '  ·  模态' : '') +
                            (w.timestamps.interactiveAtMs != null
                                ? '  ·  入场 ' + (w.timestamps.interactiveAtMs - w.timestamps.requestedAtMs) + ' ms'
                                : ''),
                        w.inputLocked ? 'warn' : 'good',
                    ),
                ),
            row('复用池', s.ui.pooledViews.length, s.ui.pooledViews.join(', ')),
        ],
        作用域(s) {
            const rows = [row('活动作用域', s.counts.scopes, '任务共 ' + s.counts.tasks + ' 个，父级包含子级在途任务')];
            const walk = (scope: ScopeSnapshot, parent?: number) => {
                rows.push(
                    row(
                        '#' + scope.id + ' ' + scope.label,
                        scope.inFlightCount + ' 任务',
                        '清理 ' + scope.cleanupCount + (parent ? '  ·  父级 #' + parent : '  ·  根作用域'),
                        scope.inFlightCount ? 'warn' : '',
                    ),
                );
                for (const child of scope.children) walk(child, scope.id);
            };
            for (const root of s.scopes) walk(root);
            return rows;
        },
        资源(s) {
            const owners = new Map(s.diagnostics.holdings.map((h) => [h.scope, ownerName(h)]));
            const a = s.assets,
                r = s.resources;
            return [
                row(
                    '驻留 ' + a.residentCount + ' 项',
                    bytes(a.residentBytes ?? 0),
                    '峰值 ' + bytes(a.peakBytes ?? 0) + '  ·  闲置 ' + bytes(a.lruBytes) + ' / ' + bytes(a.maxLruBytes),
                ),
                row(
                    '排队 ' + a.queuedCount + '  ·  加载 ' + a.runningCount,
                    r.count + ' 项',
                    '合并 ' +
                        a.deduplicatedLoads +
                        '  ·  逐出 ' +
                        a.evictions +
                        '  ·  重载 ' +
                        a.reloadsAfterEviction +
                        (r.truncated ? '  ·  明细已截断' : ''),
                ),
                ...r.items.map((item) =>
                    row(
                        item.id,
                        item.state + ' · ' + bytes(item.byteSize),
                        [
                            item.bundle + ' / ' + item.type + '  ·  ' + item.elapsedMs.toFixed(1) + ' ms',
                            '租约 ' + item.activeLeases + '  ·  等待 ' + item.waiters,
                            item.owners
                                .map((o) => {
                                    const holding = owners.get(o.id);
                                    return (
                                        (holding ? holding + ' · ' : '') +
                                        '作用域 #' +
                                        o.id +
                                        ' (' +
                                        o.leases +
                                        ' 租约 / ' +
                                        o.waiters +
                                        ' 等待)'
                                    );
                                })
                                .join('  '),
                            item.dependencies.length ? '依赖 → ' + item.dependencies.join(', ') : '',
                        ]
                            .filter(Boolean)
                            .join('\n'),
                        item.state === 'timed-out' ? 'warn' : '',
                    ),
                ),
            ];
        },
        信号(s) {
            const r = s.reactivity;
            return [
                row(
                    '活跃依赖',
                    r.edges.length + ' 条' + (r.truncated ? ' · 已截断' : ''),
                    '副作用 ' + r.effects + '  ·  派生 ' + r.computed + '  ·  订阅 ' + r.subscriptions,
                ),
                row('回放探针', s.probes.count, '仅显示依赖编号和类型，不读取业务值'),
                ...r.edges.slice(0, 200).map((edge) => row('#' + edge.source + ' → #' + edge.target, edge.kind)),
                ...(r.edges.length > 200 ? [row('更多依赖见 JSON', r.edges.length - 200)] : []),
            ];
        },
        存档: (s) => [
            storageRow('应用存档', s.storage),
            ...(s.player ? [storageRow('当前玩家', s.player.storage)] : [row('玩家存档', '未登录')]),
            ...(s.storage.miniGame
                ? [
                      row(
                          '小游戏存储',
                          bytes(s.storage.miniGame.usedBytes),
                          '物理键 ' + s.storage.miniGame.keyCount + '  ·  索引扫描 ' + s.storage.miniGame.indexScans,
                      ),
                  ]
                : []),
        ],
        耗时: (s) => [
            row(
                '帧间隔',
                s.frame.samples.length + ' 帧',
                'P50 ' +
                    s.frame.p50Ms +
                    '  ·  P95 ' +
                    s.frame.p95Ms +
                    '  ·  P99 ' +
                    s.frame.p99Ms +
                    '  ·  最长 ' +
                    s.frame.maxMs +
                    ' ms',
            ),
            ...[...s.ui.timings, ...s.assets.timings]
                .sort((a, b) => b.startedAtMs - a.startedAtMs)
                .slice(0, 64)
                .map((t) =>
                    row(
                        t.key,
                        t.durationMs.toFixed(1) + ' ms',
                        t.kind +
                            '  ·  ' +
                            t.outcome +
                            (t.cache ? '  ·  ' + t.cache : '') +
                            '\n' +
                            t.phases.map((p) => p.phase + ' ' + p.elapsedMs.toFixed(1)).join('  ·  '),
                        t.outcome === 'failed' ? 'warn' : '',
                    ),
                ),
        ],
        时间线: (s) => [
            row(
                '生命周期',
                s.diagnostics.timeline.length + ' 条',
                s.diagnostics.truncated ? '仅显示最近事件' : '最新事件在前',
            ),
            ...s.diagnostics.timeline
                .slice()
                .reverse()
                .map((e) =>
                    row(
                        e.kind + (e.instance ? ' #' + e.instance : ''),
                        e.atMs + ' ms',
                        [
                            e.key,
                            e.control,
                            e.item,
                            e.line ? '行 ' + e.line : '',
                            e.durationMs === undefined ? '' : e.durationMs.toFixed(1) + ' ms',
                        ]
                            .filter(Boolean)
                            .join(' · '),
                        /error|failed|rejection/.test(e.kind) ? 'warn' : '',
                    ),
                ),
        ],
        诊断: (s) => [
            row('待确认', s.diagnostics.issues.length + ' 项', '相同窗口组合的三个稳定采样点持续增长才会提示。'),
            ...s.diagnostics.issues.map((i) => row(i.subject ?? '运行时', i.code, i.message, 'warn')),
            ...s.diagnostics.locks.map((l) =>
                row('窗口 #' + l.instance, '输入锁', l.by ? '由窗口 #' + l.by + ' 遮挡' : l.reason),
            ),
            ...s.diagnostics.holdings.map((h) => row(h.id, h.leases + ' 租约', ownerName(h) + ' · 作用域 #' + h.scope)),
        ],
        录制: () => JSON.stringify({ version: 1, steps }, null, 2),
        JSON: (s) => JSON.stringify(s, null, 2),
    };

    return { tabs, top, row };
}
