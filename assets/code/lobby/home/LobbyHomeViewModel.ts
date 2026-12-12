import type { ReadonlySignal } from '@forge/contracts';
import { computed, forgeInvariant, signal } from '@forge/core';
import { ORCHARD_LANE_MS, type BattleStageParams } from '@code/shared/contracts/battle-contract';
import type { Crop } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';

type StageEntry = Pick<Crop, 'stageId' | 'name' | 'growMs'>;

/** Lobby 只加载由作物表投影的三列。表内顺序决定选关顺序，关卡编号无需连续。 */
export class StageCatalog {
    /** 选关入口，按策划工作簿中的顺序排列。 */
    readonly rows: readonly StageEntry[];
    private readonly positions = new Map<number, number>();

    /** 从 Luban 的单表加载入口接收 JSON 行，在资产边界检查缺列或重复编号。 */
    constructor(rows: unknown[]) {
        forgeInvariant(rows.length > 0, 'FORGE_CONFIG_NOT_FOUND', 'No stages in lobby catalog');
        this.rows = rows.map((row, index) => {
            const item = row as StageEntry;
            forgeInvariant(
                Number.isSafeInteger(item?.stageId) &&
                    !this.positions.has(item.stageId) &&
                    typeof item.name === 'string' &&
                    item.name.length > 0 &&
                    Number.isSafeInteger(item.growMs) &&
                    item.growMs > 0,
                'FORGE_LUBAN_JSON_INVALID',
                `Invalid stage catalog row ${index + 1}`,
            );
            this.positions.set(item.stageId, index);
            return item;
        });
    }

    /** 返回该关卡在索引中的位置，未知编号返回 undefined。 */
    position(stageId: number): number | undefined {
        return this.positions.get(stageId);
    }
}

type StageTab =
    | { readonly kind: 'stage'; readonly caption: string; readonly stageId: number }
    | { readonly kind: 'page'; readonly caption: string; readonly nextStageId: number };

/** 大厅的钱包、选关和开局。关卡超过现有三个按钮时，最后一个按钮循环翻页。 */
export class LobbyHomeViewModel {
    private readonly selection = signal(0);

    /** 当前金币展示文字。 */
    readonly goldText: ReadonlySignal<string>;
    /** 当前钻石展示文字。 */
    readonly diamondsText: ReadonlySignal<string>;
    /** 当前选中的关卡号。 */
    readonly selectedStageId: ReadonlySignal<number>;
    /** 当前页的三个按钮，末页多出的按钮自动隐藏。 */
    readonly tabs: ReadonlySignal<readonly (StageTab | undefined)[]>;
    /** 开始按钮上的主操作标题。 */
    readonly playCaption: ReadonlySignal<string>;
    /** 开始按钮下的关卡提示。 */
    readonly stageHint: ReadonlySignal<string>;

    /** 使用大厅账户和关卡索引作为数据源。 */
    constructor(
        private readonly account: AccountStore,
        private readonly stages: StageCatalog,
    ) {
        const rows = stages.rows;
        const selected = computed(() => rows[this.selection()]);
        const size = rows.length > 3 ? 2 : 3;
        const pageCount = Math.ceil(rows.length / size);
        const page = computed(() => Math.floor(this.selection() / size));
        this.tabs = computed(() => {
            const offset = page() * size;
            const tabs: (StageTab | undefined)[] = rows.slice(offset, offset + size).map((row) => ({
                kind: 'stage',
                stageId: row.stageId,
                caption: `${row.stageId} · ${row.name}果园`,
            }));
            if (pageCount > 1) {
                const next = (page() + 1) % pageCount;
                tabs[2] = {
                    kind: 'page',
                    caption: `${next ? '下页' : '首页'} ${page() + 1}/${pageCount}`,
                    nextStageId: rows[next * size].stageId,
                };
            }
            return tabs;
        });
        this.goldText = computed(() => String(this.account.gold()));
        this.diamondsText = computed(() => String(this.account.diamonds()));
        this.selectedStageId = computed(() => selected().stageId);
        this.playCaption = computed(() => `进入「${selected().name}果园」`);
        this.stageHint = computed(() => {
            const { stageId, growMs, name } = selected();
            const seconds = Math.max(growMs, ORCHARD_LANE_MS) / 1000;
            return `第 ${stageId} 关 · ${seconds}s 可采摘 · ${name}`;
        });
    }

    /** 按照当前页解释按钮位置，翻页后自动选中新页第一关。 */
    activateTab(index: number): void {
        const tab = this.tabs()[index];
        if (tab) this.selectStage(tab.kind === 'stage' ? tab.stageId : tab.nextStageId);
    }

    /** 切换当前选中的果园关卡。 */
    selectStage(stageId: number): void {
        const position = this.stages.position(stageId);
        if (position !== undefined) this.selection.set(position);
    }

    /** 仅为已收录的关卡分配局号。 */
    startBattle(stageId = this.selectedStageId()): BattleStageParams {
        forgeInvariant(
            this.stages.position(stageId) !== undefined,
            'FORGE_CONFIG_NOT_FOUND',
            `Unknown stage ${stageId}`,
        );
        return { stageId, runId: this.account.reserveActionId() };
    }
}
