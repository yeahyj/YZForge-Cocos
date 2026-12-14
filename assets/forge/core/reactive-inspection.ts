import type { ScopeContract } from '../contracts';
import type { ConsumerNode, DepLink } from './signal-dependencies';

type DependencyKind = 'effect' | 'computed' | 'subscription';

interface Edge {
    readonly source: number;
    readonly target: number;
    readonly kind: DependencyKind;
}

/** 调试期间观察到的活跃依赖。匿名编号仅在本次采集内有效，不暴露信号值或业务对象。 */
export interface ReactiveSnapshot {
    /** 当前有活跃依赖的副作用数，排除 subscribe。 */
    readonly effects: number;
    /** 当前有上游依赖且被订阅的派生节点数。 */
    readonly computed: number;
    /** 当前的显式 subscribe 订阅数。 */
    readonly subscriptions: number;
    /** 每条边从值提供者指向读取它的消费者。 */
    readonly edges: readonly Edge[];
    /** 采样期内曾超过容量，此时计数是下限。 */
    readonly truncated: boolean;
}

// 仅保留数字和类别，避免调试器延长视图、值或回调的生存期。
class ReactiveInspection {
    readonly subscriptions = new WeakSet<ConsumerNode>();
    private readonly ids = new WeakMap<object, number>();
    private next = 0;
    private readonly observed = new WeakMap<DepLink, Edge>();
    private readonly edges = new Set<Edge>();
    private truncated = false;

    private id(node: object): number {
        const existing = this.ids.get(node);
        if (existing) return existing;
        this.ids.set(node, ++this.next);
        return this.next;
    }

    attach(link: DepLink): void {
        if (this.edges.size >= 4096) {
            this.truncated = true;
            return;
        }
        const { producer, consumer } = link;
        const edge: Edge = {
            source: this.id(producer),
            target: this.id(consumer),
            kind: this.subscriptions.has(consumer) ? 'subscription' : consumer.kind,
        };
        this.observed.set(link, edge);
        this.edges.add(edge);
    }

    detach(link: DepLink): void {
        const edge = this.observed.get(link);
        if (edge) {
            this.observed.delete(link);
            this.edges.delete(edge);
        }
    }

    snapshot(): ReactiveSnapshot {
        const targets = { effect: new Set<number>(), computed: new Set<number>(), subscription: new Set<number>() };
        const edges = Array.from(this.edges, (edge) => {
            targets[edge.kind].add(edge.target);
            return { ...edge };
        });
        return {
            effects: targets.effect.size,
            computed: targets.computed.size,
            subscriptions: targets.subscription.size,
            edges,
            truncated: this.truncated,
        };
    }
}

export let reactiveInspector: ReactiveInspection | undefined;
let owners = 0;

/** 在创建首个订阅前开启进程内的调试采集。多个调试面板共享同一张图，最后一个 owner 释放时清空。 */
export function enableReactiveInspection(owner: ScopeContract): void {
    owner.onDispose(() => {
        if (--owners === 0) reactiveInspector = undefined;
    });
    owners++;
    reactiveInspector ??= new ReactiveInspection();
}

/** 只读取已采集的依赖，不触发计算、求值或订阅。 */
export function inspectReactivity(): ReactiveSnapshot {
    return reactiveInspector?.snapshot() ?? { effects: 0, computed: 0, subscriptions: 0, edges: [], truncated: false };
}
