import { reactiveInspector } from './reactive-inspection.ts';
import type { SyncFn } from '../contracts';
import { assertSyncFunction, assertSyncValue } from './errors.ts';

/** 信号依赖图中的值提供者，通过版本号决定下游是否需要重算。 */
export interface ProducerNode {
    /** 可观察的值改变时递增的版本号。 */
    version: number;
    /** 订阅此值的链表头。 */
    firstSub: DepLink | null;
    /** 订阅此值的链表尾。 */
    lastSub: DepLink | null;
    /** 确保当前值和版本反映最新依赖。 */
    refresh(): void;
    /** 获得首个或失去末个观察者时更新上游订阅。 */
    setObserved?(observed: boolean): void;
}

/** 一次派生计算或副作用在依赖图中的记录，用于跟踪它实际读取的信号。 */
export interface ConsumerNode {
    /** 区分缓存计算和有副作用的回调。 */
    readonly kind: 'computed' | 'effect';
    /** 当前是否需要维护上游到本节点的通知链。 */
    readonly trackingSubscribers: boolean;
    /** 节点当前是否需要重新检查或执行。 */
    state: number;
    /** 本节点依赖链表的首项。 */
    firstDep: DepLink | null;
    /** 本节点依赖链表的末项。 */
    lastDep: DepLink | null;
    /** 下一条可在本轮读取中复用的旧依赖。 */
    nextDepToReuse: DepLink | null;
    /** 宽依赖在首次建立时创建索引，顺序不变时直接复用链表。 */
    depIndex?: Map<ProducerNode, DepLink>;
    /** 当前依赖收集轮次编号。 */
    trackingPass: number;
    /** 接收上游状态变化并安排检查。 */
    notify(state: number): void;
}

/** 连接一个值提供者与一个读取者，分别记录两端链表的位置。 */
export interface DepLink {
    /** 被读取的上游节点。 */
    producer: ProducerNode;
    /** 使用此值的下游节点。 */
    consumer: ConsumerNode;
    /** 读取者上次见到的值版本。 */
    seenVersion: number;
    /** 最近一次访问此依赖的收集轮次。 */
    pass: number;
    /** 上游订阅表中的前一项。 */
    prevSub: DepLink | null;
    /** 上游订阅表中的后一项。 */
    nextSub: DepLink | null;
    /** 读取者依赖表中的前一项。 */
    prevDep: DepLink | null;
    /** 读取者依赖表中的后一项。 */
    nextDep: DepLink | null;
    /** 当前是否已加入上游通知链。 */
    subscribed: boolean;
}

/** 当前正在收集依赖的派生值或副作用，无追踪读取时为 null。 */
export let activeConsumer: ConsumerNode | null = null;

let globalPassCounter = 0;

// 小型计算只维护链表。宽依赖首次建立或大幅重排时，避免为每次读取扫描整条链表。
function lookupLink(consumer: ConsumerNode, producer: ProducerNode): DepLink | undefined {
    if (consumer.depIndex) return consumer.depIndex.get(producer);
    let count = 0;
    for (let link = consumer.firstDep; link; link = link.nextDep) {
        if (link.producer === producer) return link;
        count++;
    }
    if (count >= 8) {
        const index = new Map<ProducerNode, DepLink>();
        for (let link = consumer.firstDep; link; link = link.nextDep) index.set(link.producer, link);
        consumer.depIndex = index;
    }
}

/** 记录一次实际依赖读取，尽可能复用上一轮已存在的连接。 */
export function linkProducerToConsumer(producer: ProducerNode, consumer: ConsumerNode): void {
    if (consumer.kind === 'effect' && !consumer.trackingSubscribers) return;
    const reuse = consumer.nextDepToReuse;
    if (reuse !== null && reuse.producer === producer) {
        reuse.pass = consumer.trackingPass;
        reuse.seenVersion = producer.version;
        consumer.nextDepToReuse = reuse.nextDep;
        return;
    }

    const existing = lookupLink(consumer, producer);
    if (existing) {
        if (existing.pass !== consumer.trackingPass) {
            unlinkDepFromConsumerList(consumer, existing);
            insertDepBefore(consumer, existing, reuse);
            existing.pass = consumer.trackingPass;
        }
        existing.seenVersion = producer.version;
        return;
    }

    const link: DepLink = {
        producer,
        consumer,
        seenVersion: producer.version,
        pass: consumer.trackingPass,
        prevSub: null,
        nextSub: null,
        prevDep: null,
        nextDep: null,
        subscribed: false,
    };

    consumer.depIndex?.set(producer, link);
    if (consumer.trackingSubscribers) subscribeToProducer(link);
    insertDepBefore(consumer, link, reuse);
}

/** 将连接挂入提供者的订阅链，使下游能在上游变化时收到通知。 */
export function subscribeToProducer(link: DepLink): void {
    if (link.subscribed) return;
    link.subscribed = true;
    reactiveInspector?.attach(link);
    const producer = link.producer;
    link.prevSub = producer.lastSub;
    if (producer.lastSub !== null) {
        producer.lastSub.nextSub = link;
    } else {
        producer.firstSub = link;
    }
    producer.lastSub = link;
    if (link.prevSub === null) producer.setObserved?.(true);
}

function unlinkDepFromConsumerList(consumer: ConsumerNode, link: DepLink): void {
    if (link.prevDep !== null) {
        link.prevDep.nextDep = link.nextDep;
    } else {
        consumer.firstDep = link.nextDep;
    }
    if (link.nextDep !== null) {
        link.nextDep.prevDep = link.prevDep;
    } else {
        consumer.lastDep = link.prevDep;
    }
    link.prevDep = null;
    link.nextDep = null;
}

function insertDepBefore(consumer: ConsumerNode, link: DepLink, before: DepLink | null): void {
    if (before === null) {
        link.prevDep = consumer.lastDep;
        link.nextDep = null;
        if (consumer.lastDep !== null) {
            consumer.lastDep.nextDep = link;
        } else {
            consumer.firstDep = link;
        }
        consumer.lastDep = link;
    } else {
        link.prevDep = before.prevDep;
        link.nextDep = before;
        if (before.prevDep !== null) {
            before.prevDep.nextDep = link;
        } else {
            consumer.firstDep = link;
        }
        before.prevDep = link;
    }
}

/** 从提供者一侧解除该订阅，必要时同步更新是否仍有人观察。 */
export function unlinkSubFromProducer(link: DepLink): void {
    if (!link.subscribed) return;
    link.subscribed = false;
    reactiveInspector?.detach(link);
    const producer = link.producer;
    if (link.prevSub !== null) {
        link.prevSub.nextSub = link.nextSub;
    } else {
        producer.firstSub = link.nextSub;
    }
    if (link.nextSub !== null) {
        link.nextSub.prevSub = link.prevSub;
    } else {
        producer.lastSub = link.prevSub;
    }
    link.prevSub = null;
    link.nextSub = null;
    if (producer.firstSub === null) producer.setObserved?.(false);
}

/** 开始记录一次派生计算或副作用的依赖，返回之前的追踪上下文。 */
export function beginTracking(consumer: ConsumerNode): ConsumerNode | null {
    const prev = activeConsumer;
    activeConsumer = consumer;
    consumer.trackingPass = ++globalPassCounter;
    consumer.nextDepToReuse = consumer.firstDep;
    return prev;
}

/** 移除这一轮未读到的旧依赖，并恢复上一次追踪上下文。 */
export function endTracking(consumer: ConsumerNode, prev: ConsumerNode | null): void {
    activeConsumer = prev;
    // 本轮所有读过的依赖都已移到复用游标之前，只需删除剩余的后缀。
    let cursor = consumer.nextDepToReuse;
    while (cursor !== null) {
        const next = cursor.nextDep;
        consumer.depIndex?.delete(cursor.producer);
        unlinkSubFromProducer(cursor);
        unlinkDepFromConsumerList(consumer, cursor);
        cursor = next;
    }
    if (consumer.depIndex && consumer.depIndex.size < 4) consumer.depIndex = undefined;
    consumer.nextDepToReuse = null;
}

/** 解除读取者的全部上游依赖，用于销毁或重建追踪关系。 */
export function clearAllDeps(consumer: ConsumerNode): void {
    let cursor = consumer.firstDep;
    while (cursor !== null) {
        const next = cursor.nextDep;
        unlinkSubFromProducer(cursor);
        cursor.prevDep = null;
        cursor.nextDep = null;
        cursor = next;
    }
    consumer.firstDep = null;
    consumer.lastDep = null;
    consumer.depIndex = undefined;
    consumer.nextDepToReuse = null;
}

/** 先刷新上游值，再比较版本，判断当前读取者是否确实需要重算。 */
export function haveDependenciesChanged(consumer: ConsumerNode): boolean {
    for (let link = consumer.firstDep; link !== null; link = link.nextDep) {
        link.producer.refresh();
        if (link.producer.version !== link.seenVersion) {
            return true;
        }
    }
    return false;
}

/** 将失效状态通知给当前订阅此值的下游节点。 */
export function propagateDirty(producer: ProducerNode, stateToMark: number): void {
    for (let link = producer.firstSub; link !== null; link = link.nextSub) {
        link.consumer.notify(stateToMark);
    }
}

/** 替换正在追踪依赖的节点，并返回此前的节点以便恢复。 */
export function swapActiveConsumer(next: ConsumerNode | null): ConsumerNode | null {
    const previous = activeConsumer;
    activeConsumer = next;
    return previous;
}

/** 同步执行一次读取并返回结果，期间读取的信号不会成为外层 computed 或 effect 的依赖。 */
export function untracked<R>(fn: SyncFn<R>): R {
    assertSyncFunction(fn, 'untracked');
    const prev = swapActiveConsumer(null);
    try {
        return assertSyncValue(fn(), 'untracked') as R;
    } finally {
        activeConsumer = prev;
    }
}
