import type { Signal } from '../contracts';
import { activeConsumer, linkProducerToConsumer, type ProducerNode } from './signal-dependencies.ts';
import { readSignalDraft, stageSignalWrite } from './signal-draft.ts';
import { signal } from './signals.ts';

// 只保留最近变动的订单号和版本。更久未读取的冷 computed 下次访问时重新核对，绝不漏掉变更。
const HISTORY_LIMIT = 64;
type Changes = string | Set<string>;

/** 账本只反向引用仍有订阅者的订单。未订阅的 computed 通过自身依赖链按需核对版本。 */
export class ReceiptObservers {
    private readonly active = new Map<string, Set<Signal<number>>>();
    private readonly recent = new Map<string, number>();
    private expiredThrough = 0;
    private revision = 0;
    private enabled = false;

    /** 当前有活跃订阅的订单数。 */
    get size(): number {
        return this.active.size;
    }

    /** 用信号系统的订阅和取消订阅钩子管理每笔订单的生命周期。 */
    track(id: string): void {
        if (!activeConsumer) return;
        this.enabled = true;
        const wake = signal(0);
        let checked = this.revision;
        const marker: ProducerNode = {
            version: 0,
            firstSub: null,
            lastSub: null,
            setObserved: (observed) => {
                let readers = this.active.get(id);
                if (observed) {
                    if (!readers) this.active.set(id, (readers = new Set()));
                    readers.add(wake);
                } else if (readers) {
                    readers.delete(wake);
                    if (readers.size === 0) this.active.delete(id);
                }
            },
            refresh: () => {
                if (checked < this.expiredThrough || checked < (this.recent.get(id) ?? 0)) marker.version++;
                checked = this.revision;
            },
        };
        linkProducerToConsumer(marker, activeConsumer);
        wake();
    }

    /** 订阅者可能在写入后、提交前才首次读取。暂存单号，只有多笔变更才分配集合。 */
    notify(id: string): void {
        const changes = readSignalDraft<Changes | undefined>(this, undefined);
        if (changes === undefined) stageSignalWrite(this, id);
        else if (typeof changes === 'string') {
            if (changes !== id) stageSignalWrite(this, new Set([changes, id]));
        } else changes.add(id);
    }

    /** 由 signal-draft 在 WAL 成功后调用，按提交时的订阅关系发布变更。 */
    write(changes: Changes): void {
        if (!this.enabled) return;
        if (typeof changes === 'string') this.publish(changes);
        else for (const id of changes) this.publish(id);
    }

    private publish(id: string): void {
        this.recent.delete(id);
        this.recent.set(id, ++this.revision);
        if (this.recent.size > HISTORY_LIMIT) {
            const first = this.recent.keys().next().value!;
            this.expiredThrough = this.recent.get(first)!;
            this.recent.delete(first);
        }
        this.active.get(id)?.forEach((wake) => wake.update((version) => version + 1));
    }
}
