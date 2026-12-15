import type { ScopeContract, StorageBackend } from '../contracts';
import { ForgeError, forgeInvariant } from './errors.ts';

/** 检查浏览器共享存储是否已通过持锁会话包装，防止直接打开会执行写入或日志重放的存档。 */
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

/**
 * 打开共享存档前，先用统一根前缀获取浏览器独占写入权。将返回的后端交给存档，锁随 owner 释放。已有写入者或平台缺少锁能力时会拒绝。
 * @param disk 要共享的浏览器存储，如 localStorage。
 * @param prefix 同一份存档在所有标签页使用的根前缀。
 * @param owner 持锁的会话作用域。先取得锁，再登记存档的退出刷盘。
 * @param locks Web Locks 管理器，默认取自浏览器。
 * @returns 持有写入权的存储后端。
 */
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
