import {
    Asset,
    assetManager,
    AssetManager,
    AudioClip,
    Font,
    ImageAsset,
    isValid,
    JsonAsset,
    Material,
    Prefab,
    sp,
    SpriteAtlas,
    SpriteFrame,
    Texture2D,
} from 'cc';
import type { AssetKey, AssetKind, AssetTypeMap } from '../contracts';
import { ForgeError } from '../core/errors.ts';
import type { AssetBackendDriver, LoadedAssetPayload } from './asset-cache';

declare module '../core/contracts-assets-ui' {
    interface AssetTypeMap {
        Prefab: Prefab;
        SpriteFrame: SpriteFrame;
        SpriteAtlas: SpriteAtlas;
        Texture2D: Texture2D;
        ImageAsset: ImageAsset;
        JsonAsset: JsonAsset;
        AudioClip: AudioClip;
        SkeletonData: sp.SkeletonData;
        Material: Material;
        Font: Font;
    }
}

function resolveCcAssetCtor(type: AssetKey['type']) {
    switch (type) {
        case 'Prefab':
            return Prefab;
        case 'SpriteFrame':
            return SpriteFrame;
        case 'SpriteAtlas':
            return SpriteAtlas;
        case 'Texture2D':
            return Texture2D;
        case 'ImageAsset':
            return ImageAsset;
        case 'JsonAsset':
            return JsonAsset;
        case 'AudioClip':
            return AudioClip;
        case 'SkeletonData':
            return sp.SkeletonData;
        case 'Material':
            return Material;
        case 'Font':
            return Font;
        default:
            return Asset;
    }
}

function estimateAssetBytes(asset: Asset): number | undefined {
    if (asset instanceof Texture2D) {
        return Math.max(4096, asset.width * asset.height * 4);
    }
    if (asset instanceof SpriteFrame && asset.texture) {
        return Math.max(4096, asset.texture.width * asset.texture.height * 4);
    }
    // 其他资源交给 AssetCache 应用宿主配置的 defaultAssetBytes。
    return undefined;
}

const pendingBundles = new Map<string, Promise<AssetManager.Bundle>>();

/** 同一分包的并行请求共用一次加载。成功后由 Creator 持有，失败后允许重试。 */
export function loadCocosBundle(name: string): Promise<AssetManager.Bundle> {
    const existing = assetManager.getBundle(name);
    if (existing) return Promise.resolve(existing);
    const pending = pendingBundles.get(name);
    if (pending) return pending;
    const task = new Promise<AssetManager.Bundle>((resolve, reject) => {
        assetManager.loadBundle(name, (error, bundle) => {
            if (error || !bundle)
                reject(error ?? new ForgeError('FORGE_BUNDLE_LOAD_FAILED', 'Failed loading bundle ' + name));
            else resolve(bundle);
        });
    }).finally(() => pendingBundles.delete(name));
    pendingBundles.set(name, task);
    return task;
}

/** 用 Creator 的分包与资产管理器实现资源加载和释放，传给 AssetCache。 */
export function createCocosAssetDriver(): AssetBackendDriver {
    return {
        async load<K extends AssetKind>(key: AssetKey<K>): Promise<LoadedAssetPayload<AssetTypeMap[K]>> {
            const bundle = await loadCocosBundle(key.bundle);
            const ctor = resolveCcAssetCtor(key.type);
            return new Promise<LoadedAssetPayload<AssetTypeMap[K]>>((resolve, reject) => {
                bundle.load(key.path, ctor, (err, loaded) => {
                    if (err || !loaded) {
                        reject(err ?? new Error(`Failed loading asset "${key.id}"`));
                        return;
                    }
                    try {
                        const byteSize = key.estimatedBytes ?? estimateAssetBytes(loaded);
                        loaded.addRef();
                        resolve({ asset: loaded as AssetTypeMap[K], byteSize });
                    } catch (error) {
                        reject(error);
                    }
                });
            });
        },
        release(_key, rawAsset): void {
            const asset = rawAsset as Asset | null | undefined;
            if (asset && isValid(asset, true)) {
                asset.decRef(true);
            }
        },
    };
}
