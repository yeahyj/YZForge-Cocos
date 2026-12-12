import { forgeInvariant } from '../../core/errors.ts';

/** 一个事件可同时推进多个目标。sum 累加事件数量，best 保留单次事件最高值。 */
export interface QuestGoal<E extends string | number> {
    readonly id: string | number;
    readonly event: E;
    readonly target: number;
    readonly mode?: 'sum' | 'best';
}

/** 可直接持久化的进度。按目标 ID 保存，配置行重新排序也能恢复。 */
export interface QuestState {
    readonly counts: Readonly<Record<string, number>>;
    readonly claimed: boolean;
}

/** 编译单个任务的目标与事件索引，同一实例可处理不同玩家或不同周期的进度。 */
export class Quest<E extends string | number> {
    private readonly goals: QuestGoal<E>[] = [];
    private readonly byEvent = new Map<E, QuestGoal<E>[]>();

    /** 每个目标要求正整数目标值，ID 写入 JSON 后仍须唯一。 */
    constructor(goals: readonly QuestGoal<E>[]) {
        forgeInvariant(goals.length > 0, 'FORGE_QUEST_GOAL', 'Provide at least one goal');
        const ids = new Set<string>();
        for (const goal of goals) {
            const id = String(goal.id);
            forgeInvariant(
                id.trim() && !ids.has(id) && Number.isSafeInteger(goal.target) && goal.target > 0,
                'FORGE_QUEST_GOAL',
                'Expected unique goal IDs and positive safe integer targets',
            );
            ids.add(id);
            const copy = { id: goal.id, event: goal.event, mode: goal.mode, target: goal.target };
            this.goals.push(copy);
            const group = this.byEvent.get(goal.event);
            if (group) group.push(copy);
            else this.byEvent.set(goal.event, [copy]);
        }
    }

    /** 开始新一轮任务。周期切换与轮次标识由调用方决定。 */
    initial(): QuestState {
        return { counts: Object.fromEntries(this.goals.map(({ id }) => [id, 0])), claimed: false };
    }

    /** 在读取存档时检查目标集合、计数和领奖标记是否一致。 */
    validate(value: unknown): value is QuestState {
        if (!value || typeof value !== 'object') return false;
        const { counts, claimed } = value as Partial<QuestState>;
        if (!counts || typeof counts !== 'object' || Array.isArray(counts) || typeof claimed !== 'boolean')
            return false;
        if (Object.keys(counts).length !== this.goals.length) return false;
        for (const { id, target } of this.goals) {
            if (!Object.prototype.hasOwnProperty.call(counts, id)) return false;
            const count = counts[id];
            if (!Number.isSafeInteger(count) || count < 0 || count > target || (claimed && count < target))
                return false;
        }
        return true;
    }

    /** 仅访问对应事件的目标。达到目标后封顶，无变化时返回原状态。 */
    advance(state: QuestState, event: E, amount = 1): QuestState {
        const goals = this.byEvent.get(event);
        if (!goals || state.claimed) return state;
        forgeInvariant(
            Number.isSafeInteger(amount) && amount >= 0,
            'FORGE_QUEST_AMOUNT',
            'Expected a nonnegative safe integer event amount',
        );
        let counts: Record<string, number> | undefined;
        for (const { id, mode, target } of goals) {
            const current = state.counts[id];
            const next =
                mode === 'best'
                    ? Math.min(target, Math.max(current, amount))
                    : current + Math.min(target - current, amount);
            if (next === current) continue;
            counts ??= { ...state.counts };
            counts[id] = next;
        }
        return counts ? { counts, claimed: false } : state;
    }

    /** 所有目标完成后才能领奖。 */
    status(state: QuestState): 'active' | 'ready' | 'claimed' {
        if (state.claimed) return 'claimed';
        return this.goals.every(({ id, target }) => state.counts[id] === target) ? 'ready' : 'active';
    }

    /** 返回待写回的新进度。不可领取时返回 undefined，调用方应将进度与奖励一起提交。 */
    claim(state: QuestState): QuestState | undefined {
        return this.status(state) === 'ready' ? { counts: state.counts, claimed: true } : undefined;
    }
}
