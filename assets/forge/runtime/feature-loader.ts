import { ForgeError, type Scope } from '@forge/core';
import type { FeatureBundleInstaller } from '@forge/contracts';

/** 为同一分包合并并发加载，安装失败或应用关闭时收回全部注册。 */
export function createFeatureLoader<C>(
    owner: Scope,
    label: string,
    load: () => Promise<FeatureBundleInstaller<C>>,
    context: (scope: Scope) => C,
): () => Promise<void> {
    let installed: Promise<void> | undefined;
    return () => {
        if (owner.disposed) return Promise.reject(new ForgeError('FORGE_SCOPE_DISPOSED', label));
        if (installed) return installed;
        const scope = owner.child(label);
        const task = Promise.resolve()
            .then(() => {
                if (scope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', label);
                return load();
            })
            .then((entry) => {
                if (scope.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', label);
                return entry.install(context(scope));
            });
        installed = scope.guardAsync(task).catch((error: unknown) => {
            installed = undefined;
            scope.dispose();
            throw error;
        });
        return installed;
    };
}
