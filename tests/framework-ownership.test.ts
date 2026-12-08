import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
    defineViewKey,
    defineAssetKey,
    type ViewDescriptor,
    type AssetTypeMap,
    type AssetKind,
    type ScopeContract,
    defineRedDotKey,
} from '@forge/contracts';
import { Scope, SystemClockDriver, RedDotEngine, effect, signal } from '@forge/core';
import { UIManager } from '../assets/forge/runtime/ui-manager';
import { AssetCache } from '../assets/forge/runtime/asset-cache';
import { VirtualListEngine } from '../assets/forge/runtime/virtual-list';
import { SpriteSlotBinder } from '../assets/forge/runtime/sprite-slot';
import { HotUpdateValidator, type HotUpdateReleaseManifest } from '../assets/forge/runtime/pal-native';
import { createMemoryNodeHost, MockRuntimeNode } from './helpers/memory-node-host';

function gate<T>() {
    let release!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

it('cancels unregistered preparations and keeps late exits out of a replacement registration pool', async () => {
    const host = createMemoryNodeHost(),
        assets = new AssetCache({
            load: async () => {
                throw Error('Unexpected asset load');
            },
            release() {},
        });
    const ui = new UIManager({ rootNode: host.createNode('root'), host, assets, clock: new SystemClockDriver(false) });
    const key = defineViewKey<number, void, 'popup'>('test.dynamic', 'popup');
    const late = gate<number>(),
        exit = gate<void>(),
        mounted: number[] = [],
        nodes: MockRuntimeNode[] = [];
    let released = 0;
    type Descriptor = ViewDescriptor<number, void, 'popup', MockRuntimeNode, number>;
    class ShopDescriptor implements Descriptor {
        #key = key;
        get key() {
            return this.#key;
        }
        readonly cachePolicy = 'keepOne';
        prepare(owner: ScopeContract, price: number) {
            assert.equal(this.#key.id, key.id);
            owner.onDispose(() => {
                released++;
            });
            return price === 0 ? late.promise : price;
        }
        createView(): ReturnType<Descriptor['createView']> {
            assert.equal(this.#key.id, key.id);
            const node = host.createNode('shop');
            nodes.push(node);
            return {
                node,
                onMount(_session, price) {
                    mounted.push(price);
                },
                playExitTransition() {
                    return node === nodes[0] ? exit.promise : undefined;
                },
            };
        }
    }
    const descriptor = new ShopDescriptor();
    const first = ui.register(descriptor);
    const pending = ui.open(key, 0);
    const live = ui.open(key, 30);
    assert.deepEqual(mounted, [30]);
    first.dispose();
    assert.deepEqual(await pending, { status: 'cancelled' });
    assert.ok(released >= 1);
    const replacement = ui.register(descriptor);
    const reopened = ui.open(key, 45);
    await ui.closeTop('popup');
    await reopened;
    late.release(90);
    exit.release();
    await live;
    assert.equal(nodes[0].destroyed, true);
    assert.equal(nodes[1].destroyed, false);
    const pooled = ui.open(key, 55);
    assert.deepEqual(mounted, [30, 45, 55]);
    assert.equal(nodes.length, 2);
    first.dispose();
    replacement.dispose();
    await pooled;
    assert.equal(nodes[1].destroyed, true);
    assert.equal(released, 4);
    ui.dispose();
    assets.dispose();
});

it('updates one cell in a 10,000 item variable list and lets its native viewport handle elastic offsets', async () => {
    let native = false;
    const host = { ...createMemoryNodeHost(), ownsScroll: () => native },
        owner = new Scope('list');
    const viewport = host.createNode('view'),
        content = host.createNode('content'),
        template = host.createNode('cell');
    host.setSize(viewport, 100, 100);
    host.appendChild(content, template);
    let measures = 0,
        bindings = 0;
    const list = new VirtualListEngine(host, viewport, content).mount<{ id: number; height: number; title?: string }>({
        owner,
        source: { mode: 'embedded-template', templateNode: template },
        keyOf: (item) => item.id,
        layout: {
            itemWidth: 90,
            itemHeight: (item) => {
                measures++;
                return item.height;
            },
        },
        maxCreatePerFrame: 0,
        bindSlot() {
            bindings++;
        },
    });
    const items = Array.from({ length: 10000 }, (_, id) => ({ id, height: 20 + (id % 3) }));
    list.setItems(items);
    await list.whenReady();
    native = true;
    host.setPosition(content, 0, 10);
    viewport.triggerDrag(0, 10);
    assert.equal(content.y, 10);
    native = false;
    viewport.triggerDrag(0, 10);
    assert.equal(content.y, 20);
    native = true;
    list.scrollToOffset(0);
    measures = bindings = 0;
    list.updateItem(0, { ...items[0], title: 'edited' });
    assert.deepEqual([measures, bindings], [1, 1]);
    const extent = list.inspect().contentExtent;
    list.updateItem(0, { id: 0, height: 50 });
    assert.equal(list.inspect().contentExtent, extent + 30);
    host.setPosition(content, 0, -12);
    assert.deepEqual([content.y, list.inspect().scrollOffset], [-12, 0]);
    host.setPosition(content, 0, extent + 200);
    assert.equal(content.y, extent + 200);
    list.setItems(items.slice(0, 2));
    assert.deepEqual([content.y, list.inspect().scrollOffset], [0, 0]);
    owner.dispose();
});

it('retains the sprite across owner handoff, ignores equivalent rebinding, and rejects conflicting identities after eviction', async () => {
    const host = createMemoryNodeHost(),
        node = host.createNode('sprite'),
        frame = { texture: true };
    const cache = new AssetCache(
        { load: async <K extends AssetKind>() => ({ asset: frame as unknown as AssetTypeMap[K] }), release() {} },
        { maxLruBytes: 0 },
    );
    const writes: unknown[] = [];
    const slot = new SpriteSlotBinder(
        {
            ...host,
            setSpriteAsset: (_node, _frame) => {
                writes.push(_frame);
            },
        },
        node,
        cache,
    );
    const a = new Scope('A'),
        b = new Scope('B'),
        key = defineAssetKey('icon', 'ui', 'icon', 'SpriteFrame');
    slot.bind(key, a);
    await cache.whenIdle();
    await Promise.resolve();
    const before = writes.length,
        generation = slot.currentGeneration;
    slot.bind({ ...key }, a);
    assert.deepEqual([writes.length, slot.currentGeneration], [before, generation]);
    slot.bind(key, b);
    a.dispose();
    assert.ok(writes.slice(before).every((value) => value === frame));
    assert.equal(cache.inspect().activeLeaseCount, 1);
    b.dispose();
    assert.equal(writes.at(-1), null);
    assert.throws(() => cache.getSync({ ...key, path: 'other' }), { code: 'FORGE_ASSET_KEY_CONFLICT' });
    slot.dispose();
    cache.dispose();
});

it('a late native download cannot replace the active bytes of another successful updater', async () => {
    const files = new Map<string, Uint8Array>(),
        started = gate<void>(),
        resume = gate<void>();
    const fs = {
        readFile: (path: string) => files.get(path) ?? null,
        writeFile: (path: string, v: Uint8Array) => {
            files.set(path, v);
        },
        removePath: (path: string) => {
            for (const key of files.keys()) if (key === path || key.startsWith(path + '/')) files.delete(key);
        },
    };
    const manifest = (byte: number): HotUpdateReleaseManifest => ({
        releaseId: 'shared',
        minClientVersion: '1',
        assetFormatVersion: 1,
        signature: 'trusted',
        bundles: [
            {
                bundle: 'main',
                version: '1',
                required: true,
                files: [{ path: 'level', sizeBytes: 1, checksum: String(byte) }],
            },
        ],
    });
    const options = {
        fs,
        clientVersion: '1',
        assetFormatVersion: 1,
        verifySignature: () => true,
        digest: (data: Uint8Array) => String(data[0]),
    };
    const slow = new HotUpdateValidator({
        ...options,
        downloadFile: async () => {
            started.release();
            await resume.promise;
            return Uint8Array.of(1);
        },
    });
    const fast = new HotUpdateValidator({ ...options, downloadFile: async () => Uint8Array.of(2) });
    const late = slow.stageAndActivate(manifest(1));
    await started.promise;
    assert.equal((await fast.stageAndActivate(manifest(2))).status, 'activated');
    resume.release();
    assert.equal((await late).status, 'superseded');
    assert.equal((await fast.stageAndActivate(manifest(2))).status, 'up-to-date');
    assert.ok([...files.keys()].every((key) => !key.startsWith('hotupdate/staging/')));
    const published = [...files.keys()].find((key) => key.endsWith('/level'))!;
    assert.deepEqual([...files.get(published)!], [2]);
    const metadata = [...files.keys()].find((key) => key.endsWith('/manifest.json'))!;
    fs.writeFile(metadata, new Uint8Array());
    assert.equal((await fast.stageAndActivate(manifest(2))).status, 'failed');
});

it('releases a late sprite lease for a destroyed node and contains asynchronous attachment failures', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    for (const brokenSetter of [false, true]) {
        const host = createMemoryNodeHost(),
            node = host.createNode('target'),
            owner = new Scope('survivor');
        const frame = { name: 'frame' },
            ready = gate<void>();
        const cache = new AssetCache(
            {
                load: async <K extends AssetKind>() => {
                    await ready.promise;
                    return { asset: frame as unknown as AssetTypeMap[K], byteSize: 1 };
                },
                release() {},
            },
            { maxLruBytes: 0 },
        );
        let invalidWrites = 0;
        const slot = new SpriteSlotBinder(
            {
                ...host,
                setSpriteAsset(target, sprite) {
                    if (target.destroyed) {
                        invalidWrites++;
                        throw Error('stale node');
                    }
                    if (brokenSetter && sprite === frame) throw Error('renderer failed');
                    host.setSpriteAsset(target, sprite);
                },
            },
            node,
            cache,
        );
        const key = defineAssetKey('late', 'ui', 'frame', 'SpriteFrame');
        slot.bind(key, owner);
        if (!brokenSetter) host.destroyNode(node);
        ready.release();
        await cache.whenIdle();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(invalidWrites, 0);
        assert.equal(cache.inspect().activeLeaseCount, 0);
        assert.equal(owner.inspect().children.length, 0);
        assert.equal(owner.disposed, false);
        slot.dispose();
        owner.dispose();
        cache.dispose();
    }
    assert.equal(errors.mock.callCount(), 1);
});

it('releases leaf, signal and group registrations when their observer closes the owner during publication', () => {
    for (const kind of ['leaf', 'signal', 'group']) {
        const engine = new RedDotEngine(),
            owner = new Scope(kind),
            next = new Scope('replacement');
        const key = defineRedDotKey(kind),
            child = defineRedDotKey('child');
        engine.defineLeaf(child, 1);
        const count = engine.signalOf(key);
        const observer = effect(() => {
            if (count() > 0) owner.dispose();
        });
        const first =
            kind === 'leaf'
                ? engine.defineLeaf(key, 1, owner)
                : kind === 'signal'
                  ? engine.bindSignal(key, signal(1), owner)
                  : engine.defineGroup(key, [child], 'sum', owner);
        assert.equal(owner.disposed, true);
        assert.equal(count(), 0);
        engine.defineLeaf(key, 2, next);
        first.dispose();
        assert.equal(count(), 2);
        next.dispose();
        observer.dispose();
        engine.dispose();
    }
});

it('resumes only verified files after a native download interruption across validator instances', async () => {
    for (const damaged of [false, true]) {
        const files = new Map<string, Uint8Array>(),
            calls: string[] = [];
        let disconnected = true;
        const fs = {
            readFile: (p: string) => files.get(p) ?? null,
            writeFile: (p: string, v: Uint8Array) => {
                files.set(p, v);
            },
            removePath: (p: string) => {
                for (const k of files.keys()) if (k === p || k.startsWith(p + '/')) files.delete(k);
            },
        };
        const options = {
            fs,
            clientVersion: '1',
            assetFormatVersion: 1,
            verifySignature: () => true,
            digest: (bytes: Uint8Array) => String(bytes[0]),
            downloadFile: async (_release: string, _bundle: string, path: string) => {
                calls.push(path);
                if (path === 'B' && disconnected) throw Error('offline');
                return Uint8Array.of(path === 'A' ? 1 : 2);
            },
        };
        const manifest: HotUpdateReleaseManifest = {
            releaseId: 'season',
            minClientVersion: '1',
            signature: 'signed',
            assetFormatVersion: 1,
            bundles: [
                {
                    bundle: 'main',
                    version: '1',
                    required: true,
                    files: [
                        { path: 'A', sizeBytes: 1, checksum: '1' },
                        { path: 'B', sizeBytes: 1, checksum: '2' },
                    ],
                },
            ],
        };
        const first = await new HotUpdateValidator(options).stageAndActivate(manifest);
        assert.equal(first.status, 'failed');
        assert.equal(first.activeReleaseId, null);
        const staged = [...files.keys()].find((p) => p.startsWith('hotupdate/staging/') && p.endsWith('/A'));
        assert.ok(staged);
        if (damaged) files.set(staged, Uint8Array.of(9));
        disconnected = false;
        const retry = await new HotUpdateValidator(options).stageAndActivate(manifest);
        assert.equal(retry.status, 'activated');
        assert.deepEqual([retry.reusedFiles, retry.downloadedFiles], damaged ? [0, 2] : [1, 1]);
        assert.deepEqual(calls, damaged ? ['A', 'B', 'A', 'B'] : ['A', 'B', 'B']);
        assert.ok(![...files.keys()].some((p) => p.startsWith('hotupdate/staging/')));
    }
});
