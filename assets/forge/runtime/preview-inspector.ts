import { sys, type Node } from 'cc';
import type { Scope, TransactionalPersistStore } from '@forge/core';
import type { AssetCache } from './asset-cache';
import type { UIManager } from './ui-manager';
import { onCocosFrame } from './cocos-frame';

/** 仅由 Creator 预览分支安装。只提供按需取样的只读接口，不持有游戏状态副本。 */
export function installPreview(
    owner: Scope,
    ui: UIManager<Node>,
    assets: AssetCache,
    storage: TransactionalPersistStore,
) {
    const probes = new Map<string, () => unknown>();
    const ring = new Float32Array(180);
    let frames = 0;
    let last = performance.now();
    onCocosFrame(
        'afterDraw',
        () => {
            const now = performance.now();
            ring[frames++ % ring.length] = now - last;
            last = now;
        },
        owner,
    );
    const bridge = Object.freeze({
        snapshot() {
            if (owner.disposed) return null;
            const samples = Array.from(
                { length: Math.min(frames, ring.length) },
                (_, i) => Math.round(ring[(Math.max(0, frames - ring.length) + i) % ring.length] * 10) / 10,
            );
            const elapsed = samples.reduce((a, b) => a + b, 0);
            const sorted = samples.slice().sort((a, b) => a - b);
            return {
                frame: {
                    frames,
                    samples,
                    fps: elapsed ? Math.round((1000 * samples.length) / elapsed) : 0,
                    p95Ms: sorted[Math.ceil(samples.length * 0.95) - 1] ?? 0,
                },
                platform: { os: sys.os, platform: sys.platform, browser: sys.isBrowser, native: sys.isNative },
                ui: ui.inspect(),
                assets: assets.inspect(),
                storage: storage.inspect(),
                scopes: [owner.inspect(), ui.inspectScopes()],
                probes: Object.fromEntries(
                    Array.from(probes, ([key, read]) => {
                        try {
                            // 诊断边界只暴露脱离原对象的 JSON，单个错误探针不能中断其他面板。
                            return [key, JSON.parse(JSON.stringify(read()))];
                        } catch {
                            return [key, { error: 'probe failed' }];
                        }
                    }),
                ),
            };
        },
    });
    const target = globalThis as typeof globalThis & { __FORGE_DEVTOOLS__?: typeof bridge };
    target.__FORGE_DEVTOOLS__ = bridge;
    owner.onDispose(() => {
        probes.clear();
        if (target.__FORGE_DEVTOOLS__ === bridge) delete target.__FORGE_DEVTOOLS__;
    });
    return {
        /** 按需读取允许公开的诊断数据。不要传入存档内容、身份标识、凭证或引擎对象。 */
        probe(name: string, read: () => unknown) {
            probes.set(name, read);
            return () => {
                if (probes.get(name) === read) probes.delete(name);
            };
        },
    };
}
