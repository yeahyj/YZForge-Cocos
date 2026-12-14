import { PREVIEW } from 'cc/env';
import type { ScopeSnapshot, UIStackSnapshot, RuntimeTiming } from '../contracts';
import type { ResourceSnapshot } from './asset-inspection';
import type { ControlAddress } from './preview-controls';

export type ViewOwner = { scope: number; view: string; instance?: number };
type Event = {
    atMs: number;
    kind: string;
    instance?: number;
    key?: string;
    control?: string;
    item?: string;
    line?: number;
    durationMs?: number;
};
type Issue = { code: string; message: string; subject?: string };
type Counts = Readonly<Record<string, number>>;
const metrics = ['leases', 'scopes', 'cleanups', 'tasks', 'subscriptions', 'effects'] as const;
const titles = ['资源租约', '作用域', '清理回调', '在途任务', '订阅', '副作用'];
const entries = (s: UIStackSnapshot) =>
    [s.scene, s.pendingScene, ...s.pages, ...s.popups, ...s.overlays].filter((w) => !!w);

/** 生命周期事件独立于面板刷新，保留有限的标识与数值。导出时按当前账号重新脱敏。 */
export function createPreviewDiagnostics(now: () => number, start: number) {
    if (!PREVIEW) throw Error('Preview required');
    let previous = new Map<number, { state: string; locked: boolean; view: string }>();
    const events: Event[] = [];
    let dropped = 0;
    const faults: Event[] = [];
    const samples: { time: number; screen: string; counts: Counts }[] = [];
    function append(event: Event) {
        if (events.length >= 160) {
            events.shift();
            dropped++;
        }
        events.push(event);
    }
    const elapsed = () => Math.max(0, Math.round(now() - start));
    function stack(s: UIStackSnapshot) {
        const next = new Map<number, { state: string; locked: boolean; view: string }>();
        const atMs = elapsed();
        for (const w of entries(s)) {
            const instance = w.instanceId;
            const before = previous.get(instance);
            if (before?.state !== w.state) append({ kind: 'window.' + w.state, atMs, instance, key: w.viewId });
            if (before && before.locked !== w.inputLocked)
                append({ kind: w.inputLocked ? 'input.lock' : 'input.unlock', atMs, instance, key: w.viewId });
            next.set(instance, { state: w.state, locked: w.inputLocked, view: w.viewId });
        }
        for (const [instance, w] of previous)
            if (!next.has(instance)) append({ kind: 'window.removed', atMs, instance, key: w.view });
        previous = next;
    }

    function report(
        ui: UIStackSnapshot,
        scopes: readonly ScopeSnapshot[],
        resources: readonly ResourceSnapshot[],
        roots: readonly ViewOwner[],
        counts: Counts,
        { name: mask, asset, item }: Record<'name' | 'asset' | 'item', (s: string) => string>,
        timings: readonly RuntimeTiming[],
    ) {
        stack(ui);
        const atMs = elapsed();
        const problems: Issue[] = [];
        const open = entries(ui);
        const owners = new Map(roots.map((root) => [root.scope, root]));
        const queue = [...scopes];
        for (const parent of queue)
            for (const child of parent.children) {
                const owner = owners.get(parent.id);
                if (owner && !owners.has(child.id)) owners.set(child.id, owner);
                queue.push(child);
            }
        const holdings: (ViewOwner & { id: string; leases: number })[] = [];
        for (const r of resources.slice(0, 512)) {
            if (r.state === 'timed-out')
                problems.push({
                    code: 'ASSET_TIMEOUT',
                    subject: asset(r.id),
                    message: '宿主仍占用加载名额，请检查驱动回调与依赖。',
                });
            for (const o of r.owners.slice(0, 64)) {
                const owner = owners.get(o.id);
                if (owner && holdings.length < 256 && o.leases)
                    holdings.push({
                        id: asset(r.id),
                        scope: o.id,
                        instance: owner.instance,
                        view: mask(owner.view),
                        leases: o.leases,
                    });
            }
        }
        const locks: { instance: number; by?: number; reason: string }[] = [];
        let blocker: number | undefined;
        for (const w of [...open].reverse()) {
            if (w.inputLocked)
                locks.push({ instance: w.instanceId, by: blocker, reason: w.state !== 'active' ? w.state : 'modal' });
            if (w.state !== 'preparing' && (w.modal || w === ui.pendingScene)) blocker = w.instanceId;
        }
        if (
            open.length &&
            open.every((w) => w.state === 'active' || w.state === 'suspended') &&
            !counts.loads &&
            !ui.queuedPopups
        ) {
            const screen = open.map((w) => w.viewId).join('|');
            const prior = samples.filter((s) => s.screen === screen);
            const last = prior[prior.length - 1];
            if (!last || atMs - last.time >= 1000) {
                if (samples.length >= 60) samples.shift();
                samples.push({ time: atMs, screen, counts: { ...counts } });
                prior.push(samples[samples.length - 1]);
            }
            if (prior.length >= 3) {
                const [a, b, c] = prior.slice(-3);
                metrics.forEach((key, i) => {
                    if (a.counts[key] < b.counts[key] && b.counts[key] < c.counts[key] && counts[key] >= c.counts[key])
                        problems.push({
                            code: 'POSSIBLE_LEAK',
                            subject: key,
                            message:
                                titles[i] +
                                '在相同窗口组合下连续增长 ' +
                                [a, b, c].map((p) => p.counts[key]).join(' → ') +
                                '，请核对持有方与复用池。',
                        });
                });
            }
        }
        const recent = events.map((e) => ({
            ...e,
            ...(e.key && { key: mask(e.key) }),
            ...(e.control && { control: mask(e.control) }),
            ...(e.item !== undefined && { item: item(e.item) }),
        }));
        for (const t of timings)
            recent.push({
                atMs: Math.max(0, Math.round(t.startedAtMs - start + t.durationMs)),
                kind: t.kind + '.' + t.outcome,
                key: t.kind.startsWith('asset.') ? asset(t.key) : mask(t.key),
                durationMs: t.durationMs,
            });
        const timeline = recent.sort((a, b) => a.atMs - b.atMs).slice(-200);
        if (faults.length)
            problems.push({ code: 'RUNTIME_ERROR', message: '本次会话发生浏览器异常，请按时间定位并查看本地控制台。' });
        return {
            timeline,
            truncated: dropped > 0 || recent.length > timeline.length,
            faults: faults.map((e) => ({ ...e })),
            issues: problems.slice(0, 32),
            locks,
            holdings,
        };
    }
    return {
        stack,
        report,
        input(address: ControlAddress, instance: number) {
            append({
                atMs: elapsed(),
                kind: 'click',
                instance,
                key: address.view,
                control: address.control,
                item: address.item,
            });
        },
        fault(kind: 'error' | 'unhandledrejection', line?: number) {
            const e = { atMs: elapsed(), kind, line };
            if (faults.length >= 32) faults.shift();
            faults.push(e);
            append(e);
        },
        clear() {
            previous.clear();
            events.length = faults.length = samples.length = 0;
            dropped = 0;
        },
    };
}
