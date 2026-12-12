import type { StorageBackend } from '@forge/contracts';
export function memory() {
    const files = new Map<string, string>();
    const journals: string[] = [];
    const reads = new Map<string, number>();
    const disk: StorageBackend = {
        getItem(key) {
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return files.get(key) ?? null;
        },
        setItem(key, value) {
            if (key.endsWith('@wal')) journals.push(value);
            files.set(key, value);
        },
        removeItem(key) {
            files.delete(key);
        },
    };
    return { disk, files, journals, reads };
}
