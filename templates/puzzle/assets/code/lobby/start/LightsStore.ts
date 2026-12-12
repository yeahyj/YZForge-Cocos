import type { ReadonlySignal } from '@forge/contracts';
import { signal } from '@forge/core';
const full = 0x1ff;
function mask(index: number) {
    let result = 1 << index;
    if (index % 3 > 0) result |= 1 << (index - 1);
    if (index % 3 < 2) result |= 1 << (index + 1);
    if (index >= 3) result |= 1 << (index - 3);
    if (index < 6) result |= 1 << (index + 3);
    return result;
}
// 从全亮倒推起局，保证存在解。
const initial = { board: full ^ mask(0) ^ mask(4) ^ mask(7), moves: 0 };

/** 用九位掩码记录灯的状态。 */
export class LightsStore {
    private readonly current = signal(initial);
    /** 棋盘与步数一起更新。 */
    readonly state: ReadonlySignal<typeof initial> = this.current;
    /** 判断是否全部点亮。 */
    get won() {
        return this.state().board === full;
    }
    /** 翻转十字，完成后锁定。 */
    press(index: number) {
        if (this.won) return;
        const { board, moves } = this.state.peek();
        this.current.set({ board: board ^ mask(index), moves: moves + 1 });
    }
    /** 重新开始。 */
    reset() {
        this.current.set(initial);
    }
}
