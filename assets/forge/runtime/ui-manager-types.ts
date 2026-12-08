import type {
    ManagedViewInstance,
    OpenResult,
    ScopeContract,
    UILayer,
    ViewCachePolicy,
    ViewDescriptor,
    ViewKey,
} from '../contracts';
import type { Scope } from '../core/scope';
import type { RuntimeNode } from './node-host';

export interface PooledViewEntry<TNode extends RuntimeNode> {
    readonly viewId: string;
    readonly node: TNode;
    readonly view: ManagedViewInstance<unknown, unknown, TNode>;
    readonly shellScope: Scope;
    generation: number;
}

export interface ViewRegistration<TNode> {
    readonly descriptor: ViewDescriptor<unknown, unknown, UILayer, TNode>;
}

export interface ActiveViewRecord<P, R, TNode extends RuntimeNode> {
    readonly instanceId: number;
    readonly registration: ViewRegistration<TNode>;
    readonly generation: number;
    readonly descriptor: ViewDescriptor<P, R, UILayer, TNode>;
    readonly node: TNode;
    readonly blockerNode: TNode | null;
    readonly view: ManagedViewInstance<P, R, TNode>;
    readonly shellScope: Scope;
    readonly visualScope: Scope;
    readonly businessScope: Scope;
    readonly modal: boolean;
    readonly cachePolicy: ViewCachePolicy;
    state: 'preparing' | 'entering' | 'active' | 'suspended' | 'closing';
    entered: boolean;
    inputLocked: boolean;
    settledResult: OpenResult<R> | null;
    closingPromise: Promise<void> | null;
    forceAbortExit: (() => void) | null;
    resolveOpen: (result: OpenResult<R>) => void;
    readonly openPromise: Promise<OpenResult<R>>;
    readonly timestamps: {
        requestedAtMs: number;
        preparedAtMs?: number;
        mountedAtMs?: number;
        interactiveAtMs?: number;
        closingAtMs?: number;
        disposedAtMs?: number;
    };
}

export interface QueuedPopupTask {
    readonly seq: number;
    readonly priority: number;
    readonly key: ViewKey<unknown, unknown, 'popup'>;
    readonly params: unknown;
    readonly owner?: ScopeContract;
    readonly resolve: (result: OpenResult<unknown>) => void;
    cancelled: boolean;
    detachOwner: () => void;
}
