import type { ScopeContract } from '@forge/contracts';
import { CommandStore } from '@forge/kits/command';
import { BoardGrid } from '@forge/kits/grid';

export interface Voyage {
    readonly leg: number;
    readonly cell: number;
    readonly cargo: number;
    readonly turns: number;
    readonly total: number;
    readonly delivered: boolean;
}
const board = new BoardGrid(3, 3);
export const initial: Voyage = { leg: 1, cell: 0, cargo: 0, turns: 0, total: 0, delivered: false };
export const remaining = (s: Voyage) => 11 - s.leg - s.turns;

/** 航线每程旋转四分之一圈。对角两岛收信，剩余角落交付。 */
function rotate(cell: number, leg: number) {
    for (let i = 1; i < leg; i++) {
        const { x, y } = board.position(cell);
        cell = board.index(2 - y, x);
    }
    return cell;
}
export function tile(s: Voyage, cell: number) {
    if (cell === rotate(8, s.leg)) return 'port';
    if (cell === rotate(2, s.leg) && !(s.cargo & 1)) return 'first';
    if (cell === rotate(6, s.leg) && !(s.cargo & 2)) return 'second';
    if (cell === 4 && (s.turns + s.leg) % 3 === 0) return 'tide';
    if (s.leg > 1 && cell === rotate(7, s.leg)) return 'reef';
    return 'water';
}
export function navigable(s: Voyage, to: number) {
    if (s.delivered || !remaining(s) || board.distance(s.cell, to) !== 1) return false;
    const kind = tile(s, to);
    return kind !== 'reef' && kind !== 'tide';
}

/** 纯规则可直接用于自动寻路、轨迹校验和命令撤销。 */
export function sail(s: Voyage, to: number): Voyage {
    if (!navigable(s, to)) return s;
    const kind = tile(s, to);
    const cargo = s.cargo | (kind === 'first' ? 1 : kind === 'second' ? 2 : 0);
    const total = s.total + 1;
    const delivered = kind === 'port' && cargo === 3;
    if (delivered && s.leg < 3) return { ...initial, total, leg: s.leg + 1, cell: rotate(0, s.leg + 1) };
    return { ...s, cell: to, turns: s.turns + 1, cargo, total, delivered };
}

/** 所有历史都属于当前窗口，跨航程也能撤回。 */
export class CourierStore extends CommandStore<Voyage, number> {
    constructor(owner: ScopeContract) {
        super(owner, initial, sail, 32);
    }
    tap(cell: number) {
        if (cell === this.state.peek().cell) this.undo();
        else this.execute(cell);
    }
    restart() {
        this.reset(initial);
    }
}
