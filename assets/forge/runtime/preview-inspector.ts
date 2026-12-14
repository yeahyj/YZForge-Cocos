import { PREVIEW } from 'cc/env';
import { Game, game, sys, type Node } from 'cc';
import { enableReactiveInspection, inspectReactivity, type Scope, type TransactionalPersistStore } from '@forge/core';
import type { ClockDriver, ReadonlySignal } from '../contracts';
import type { AssetCache } from './asset-cache';
import type { UIManager } from './ui-manager';
import type { PlayerSession } from './player-session';
import type { MemoryGovernor } from './resource-policy';
import { onCocosFrame } from './cocos-frame.ts';
import { DeviceProfiler, type DeviceProfileReport } from './device-profiler.ts';
import { createPreviewMonitor } from './preview-snapshot.ts';
import { mountPreviewPanel } from './preview-panel.ts';
import { indexControls } from './preview-controls.ts';

/** Creator 会独立打包每个脚本。每个预览入口都使用 PREVIEW，便于构建时裁掉实现。 */
export function installPreview(
    owner: Scope,
    ui: UIManager<Node>,
    assets: AssetCache,
    storage: TransactionalPersistStore,
    clock: ClockDriver,
    memory: MemoryGovernor<Node>,
    player: ReadonlySignal<PlayerSession | null>,
) {
    if (!PREVIEW) return;
    const monitor = owner.own(
        createPreviewMonitor({
            now: () => performance.now(),
            appScope: () => owner.inspect(),
            uiScope: () => ui.inspectScopes(),
            ui: () => ui.inspect(),
            owners: () => ui.inspectViewOwners(),
            assets: () => assets.inspect(),
            resources: () => assets.inspectResources(),
            player,
            storage,
            clock,
            memory,
            reactivity: inspectReactivity,
            platform: {
                os: String(sys.os),
                platform: String(sys.platform),
                browser: sys.isBrowser,
                native: sys.isNative,
            },
        }),
    );
    enableReactiveInspection(owner);
    ui.stack.subscribe(() => monitor.diagnostics.stack(ui.stack.peek()), owner);
    const onError = (e: ErrorEvent) => monitor.diagnostics.fault('error', e.lineno);
    const onReject = () => monitor.diagnostics.fault('unhandledrejection');
    globalThis.addEventListener?.('error', onError);
    globalThis.addEventListener?.('unhandledrejection', onReject);
    owner.onDispose(() => {
        globalThis.removeEventListener?.('error', onError);
        globalThis.removeEventListener?.('unhandledrejection', onReject);
    });
    owner.listen<void>(
        (notify) => clock.onStateChange(notify),
        () => monitor.resetFrame(),
    );
    onCocosFrame('afterDraw', () => monitor.recordFrame(), owner);
    let sampling = false;
    // 在真实应用的作用域和资源缓存里采样，Chrome 只接收最终报告，避免轮询扰动帧间隔。
    const profile = async (deviceClass: string, scenario: string) => {
        if (sampling) throw Error('A preview sample is already active');
        const capture = owner.child('preview-sample');
        sampling = true;
        try {
            const profiler = capture.own(
                new DeviceProfiler(
                    { platform: 'web', tier: memory.tier, build: 'creator-preview', deviceClass, scenario },
                    assets,
                    owner,
                    ui,
                ),
            );
            profiler.watch(clock, (notify) => onCocosFrame('afterDraw', notify, capture));
            return await new Promise<DeviceProfileReport>((resolve, reject) => {
                let frames = 0;
                const timeout = setTimeout(() => reject(Error('Preview sample timed out')), 28000);
                capture.onDispose(() => {
                    clearTimeout(timeout);
                    reject(Error('Preview closed while sampling'));
                });
                onCocosFrame(
                    'afterDraw',
                    () => {
                        if (++frames % 110 !== 0) return;
                        try {
                            profiler.checkpoint();
                            if (frames === 330) resolve(profiler.report());
                        } catch (error) {
                            reject(error);
                        }
                    },
                    capture,
                );
            });
        } finally {
            sampling = false;
            capture.dispose();
        }
    };
    const controls = () => indexControls(ui, monitor);
    const openPanel = mountPreviewPanel(owner, monitor, controls);
    const bridge = Object.freeze({
        openPanel,
        controls,
        matchesView: (id: string, action: 'view' | 'absent') => !owner.disposed && monitor.matchesView(id, action),
        profile,
        // 仅由隔离回放页面使用。inspect 管道只读取快照，不接受操作指令。
        async exercise(event: string) {
            if (owner.disposed) throw Error('Preview closed');
            if (event === 'back') return ui.back();
            if (event === 'low-memory') memory.handleMemoryWarning('low');
            else if (event === 'resume') {
                try {
                    game.emit(Game.EVENT_HIDE);
                } finally {
                    game.emit(Game.EVENT_SHOW);
                }
            } else throw Error('Unknown preview event');
            return true;
        },
        snapshot: () => (owner.disposed ? null : monitor.snapshot()),
        controlName: (name: string) => (owner.disposed ? null : monitor.controlName(name)),
        matchesSignal: (name: string, expected: unknown) => !owner.disposed && monitor.matchesSignal(name, expected),
    });
    const target = globalThis as typeof globalThis & {
        __FORGE_DEVTOOLS__?: typeof bridge;
        __FORGE_OPEN_PANEL__?: boolean;
    };
    target.__FORGE_DEVTOOLS__ = bridge;
    if (target.__FORGE_OPEN_PANEL__) openPanel();
    owner.onDispose(() => {
        if (target.__FORGE_DEVTOOLS__ === bridge) delete target.__FORGE_DEVTOOLS__;
    });
    return {
        /** 登记供预览回放使用的断言探针，快照只暴露登记数量。 */
        probe(name: string, read: () => unknown) {
            return owner.disposed ? () => {} : monitor.probe(name, read);
        },
    };
}
