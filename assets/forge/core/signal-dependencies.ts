import type { SyncFn } from '../contracts';
import { assertSyncFunction, assertSyncValue } from './errors';

export interface ProducerNode {
    version: number;
    firstSub: DepLink | null;
    lastSub: DepLink | null;
    refresh(): void;
    setObserved?(observed: boolean): void;
}

export interface ConsumerNode {
    readonly kind: 'computed' | 'effect';
    readonly trackingSubscribers: boolean;
    state: number;
    firstDep: DepLink | null;
    lastDep: DepLink | null;
    nextDepToReuse: DepLink | null;
    trackingPass: number;
    notify(state: number): void;
}

export interface DepLink {
    producer: ProducerNode;
    consumer: ConsumerNode;
    seenVersion: number;
    pass: number;
    prevSub: DepLink | null;
    nextSub: DepLink | null;
    prevDep: DepLink | null;
    nextDep: DepLink | null;
    subscribed: boolean;
}

export let activeConsumer: ConsumerNode | null = null;

let globalPassCounter = 0;

export function linkProducerToConsumer(producer: ProducerNode, consumer: ConsumerNode): void {
    const reuse = consumer.nextDepToReuse;
    if (reuse !== null && reuse.producer === producer) {
        reuse.pass = consumer.trackingPass;
        reuse.seenVersion = producer.version;
        consumer.nextDepToReuse = reuse.nextDep;
        return;
    }

    // Check if producer was already linked earlier in this pass or later in old list
    for (let cursor = consumer.firstDep; cursor !== null; cursor = cursor.nextDep) {
        if (cursor.producer === producer) {
            if (cursor.pass === consumer.trackingPass) {
                cursor.seenVersion = producer.version;
                return;
            }
            // Detach from current position and move before `reuse` (or tail) to keep order
            unlinkDepFromConsumerList(consumer, cursor);
            insertDepBefore(consumer, cursor, reuse);
            cursor.pass = consumer.trackingPass;
            cursor.seenVersion = producer.version;
            return;
        }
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

    if (consumer.trackingSubscribers) subscribeToProducer(link);
    insertDepBefore(consumer, link, reuse);
}

export function subscribeToProducer(link: DepLink): void {
    if (link.subscribed) return;
    link.subscribed = true;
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

export function unlinkSubFromProducer(link: DepLink): void {
    if (!link.subscribed) return;
    link.subscribed = false;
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

export function beginTracking(consumer: ConsumerNode): ConsumerNode | null {
    const prev = activeConsumer;
    activeConsumer = consumer;
    consumer.trackingPass = ++globalPassCounter;
    consumer.nextDepToReuse = consumer.firstDep;
    return prev;
}

export function endTracking(consumer: ConsumerNode, prev: ConsumerNode | null): void {
    activeConsumer = prev;
    // Prune any upstream dependencies not visited in this pass (conditional branch cleanup!)
    let cursor = consumer.firstDep;
    while (cursor !== null) {
        const next = cursor.nextDep;
        if (cursor.pass !== consumer.trackingPass) {
            unlinkSubFromProducer(cursor);
            unlinkDepFromConsumerList(consumer, cursor);
        }
        cursor = next;
    }
    consumer.nextDepToReuse = null;
}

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
    consumer.nextDepToReuse = null;
}

export function haveDependenciesChanged(consumer: ConsumerNode): boolean {
    for (let link = consumer.firstDep; link !== null; link = link.nextDep) {
        link.producer.refresh();
        if (link.producer.version !== link.seenVersion) {
            return true;
        }
    }
    return false;
}

export function propagateDirty(producer: ProducerNode, stateToMark: number): void {
    for (let link = producer.firstSub; link !== null; link = link.nextSub) {
        link.consumer.notify(stateToMark);
    }
}

/** Temporarily suspend dependency tracking without allocating a callback on a hot peek. */
export function swapActiveConsumer(next: ConsumerNode | null): ConsumerNode | null {
    const previous = activeConsumer;
    activeConsumer = next;
    return previous;
}

export function untracked<R>(fn: SyncFn<R>): R {
    assertSyncFunction(fn, 'untracked');
    const prev = swapActiveConsumer(null);
    try {
        return assertSyncValue(fn(), 'untracked') as R;
    } finally {
        activeConsumer = prev;
    }
}
