import { computed } from '@forge/core';
import { navigable, remaining, tile, type CourierStore } from './CourierStore.ts';

export class CourierViewModel {
    constructor(private readonly store: CourierStore) {}
    readonly title = computed(() => {
        const s = this.store.state();
        return s.delivered ? '全线送达' : remaining(s) ? '潮汐邮航' : '燃料用尽';
    });
    readonly status = computed(() => {
        const s = this.store.state();
        if (s.delivered) return '三程  ·  六封信  ·  共 ' + s.total + ' 步';
        if (!remaining(s)) return '点击小船撤回一步，或重新开始';
        return (
            '第 ' +
            s.leg +
            ' 航  ·  邮件 ' +
            (s.cargo === 3 ? 2 : s.cargo ? 1 : 0) +
            '/2  ·  余 ' +
            remaining(s) +
            ' 步'
        );
    });
    cell(index: number) {
        const s = this.store.state();
        return {
            icon: s.cell === index ? ('boat' as const) : tile(s, index),
            available: navigable(s, index),
            ready: s.cargo === 3,
        };
    }
    tap(index: number) {
        this.store.tap(index);
    }
    restart() {
        this.store.restart();
    }
    get started() {
        return this.store.state.peek().total > 0 && !this.store.state.peek().delivered;
    }
}
