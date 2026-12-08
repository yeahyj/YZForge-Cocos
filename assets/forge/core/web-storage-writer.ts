import type { ScopeContract, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors';

/** Raw browser localStorage must enter through the session writer, including on WAL recovery. */
export function assertSessionStorageBackend(disk: StorageBackend): void {
    if (
        typeof window !== 'undefined' &&
        typeof Storage !== 'undefined' &&
        disk instanceof Storage &&
        disk === window.localStorage
    ) {
        throw new ForgeError(
            'FORGE_STORAGE_WRITER_UNAVAILABLE',
            'Use acquireWebStorageWriter before opening shared localStorage',
        );
    }
}

/** Hold the browser lock through the owning scope's last flush. Each tab uses the same root save prefix. */
export function acquireWebStorageWriter(
    disk: StorageBackend,
    prefix: string,
    owner: ScopeContract,
    locks: Pick<LockManager, 'request'> | undefined = globalThis.navigator?.locks,
): Promise<StorageBackend> {
    return new Promise((resolve, reject) => {
        if (typeof locks?.request !== 'function' || !/^[^:]+:/.test(prefix) || !prefix.endsWith(':')) {
            reject(new ForgeError('FORGE_STORAGE_WRITER_UNAVAILABLE', 'Exclusive Web Storage access is unavailable'));
            return;
        }
        const namespace = prefix.slice(0, prefix.indexOf(':') + 1);
        const request = locks.request('forge/save/' + namespace, { mode: 'exclusive', ifAvailable: true }, (lock) => {
            if (owner.disposed) throw new ForgeError('FORGE_SCOPE_DISPOSED', 'Save session closed during startup');
            if (!lock) throw new ForgeError('FORGE_STORAGE_BUSY', 'Another tab owns this save');
            return new Promise<void>((release) => {
                let active = true;
                owner.onDispose(() => {
                    active = false;
                    release();
                });
                const check = (key: string) =>
                    forgeInvariant(
                        active && key.startsWith(prefix),
                        'FORGE_STORAGE_WRITER_UNAVAILABLE',
                        'Save writer is closed or key is outside its namespace',
                    );
                resolve({
                    getItem(key) {
                        check(key);
                        return disk.getItem(key);
                    },
                    setItem(key, value) {
                        check(key);
                        disk.setItem(key, value);
                    },
                    removeItem(key) {
                        check(key);
                        disk.removeItem(key);
                    },
                });
            });
        });
        void request.catch(reject);
    });
}
