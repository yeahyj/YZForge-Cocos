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

function estimateAssetBytes(asset: Asset, fallback = 64 * 1024): number {
    if (asset instanceof Texture2D) {
        return Math.max(4096, asset.width * asset.height * 4);
    }
    if (asset instanceof SpriteFrame && asset.texture) {
        return Math.max(4096, asset.texture.width * asset.texture.height * 4);
    }
    return fallback;
}

/**
 * Cocos Creator 3.8.8 `AssetManager` backend driver with explicit `addRef()` / `decRef()` tracking.
 */
export function createCocosAssetDriver(): AssetBackendDriver {
    const loadBundle = (bundleName: string): Promise<AssetManager.Bundle> => {
        const existing = assetManager.getBundle(bundleName);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            assetManager.loadBundle(bundleName, (err, bundle) => {
                if (err || !bundle) reject(err ?? new Error(`Failed loading bundle "${bundleName}"`));
                else resolve(bundle);
            });
        });
    };

    return {
        async load<K extends AssetKind>(key: AssetKey<K>): Promise<LoadedAssetPayload<AssetTypeMap[K]>> {
            const bundle = await loadBundle(key.bundle);
            const ctor = resolveCcAssetCtor(key.type);
            return new Promise<LoadedAssetPayload<AssetTypeMap[K]>>((resolve, reject) => {
                bundle.load(key.path, ctor, (err, loaded) => {
                    if (err || !loaded) {
                        reject(err ?? new Error(`Failed loading asset "${key.id}"`));
                        return;
                    }
                    loaded.addRef();
                    resolve({
                        asset: loaded as AssetTypeMap[K],
                        byteSize: key.estimatedBytes ?? estimateAssetBytes(loaded),
                    });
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
