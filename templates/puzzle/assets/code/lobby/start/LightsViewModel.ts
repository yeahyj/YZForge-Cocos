import { computed } from '@forge/core';
import type { LightsStore } from './LightsStore';

/** 九宫格的显示状态与交互。 */
export class LightsViewModel {
    /** 当前结果。 */
    readonly status = computed(() =>
        this.store.won ? '全部点亮！共 ' + this.store.state().moves + ' 步' : '步数  ' + this.store.state().moves,
    );
    constructor(private readonly store: LightsStore) {}
    /** 指定格子的颜色状态。 */
    lit(index: number) {
        return !!(this.store.state().board & (1 << index));
    }
    /** 触发该格。 */
    press(index: number) {
        this.store.press(index);
    }
    /** 重新开局。 */
    reset() {
        this.store.reset();
    }
}
