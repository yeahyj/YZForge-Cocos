import type { Disposable, UIManagerContract } from '../contracts';
import { forgeInvariant } from '../core/errors.ts';
import type { RuntimeNode } from './node-host';
import type { ViewRegistration } from './ui-manager-types';
import type { WindowStackState } from './window-stack-state';

export type ViewRegistrar<TNode = unknown> = Pick<UIManagerContract<TNode>, 'register'>;
type BundleLoader<TNode> = (views: ViewRegistrar<TNode>) => Promise<void>;

interface Entry<TNode> {
    prefix: string;
    loader: BundleLoader<TNode>;
    pending?: Promise<void>;
}

/** 只属于本次加载的注册入口。跨 await 仍指向原批次，撤销后不能再写入。 */
export class BundleViews<TNode extends RuntimeNode> implements ViewRegistrar<TNode> {
    private readonly staged = new Map<string, ViewRegistration<TNode>>();
    private finished = false;
    private readonly rollbacks: Array<() => void> = [];

    constructor(
        private readonly stack: WindowStackState<TNode>,
        /** 同一加载函数在替换前后的注册身份不同。 */
        readonly registration: object,
        private readonly current: () => boolean,
    ) {}

    private check() {
        forgeInvariant(
            !this.finished && !this.stack.disposed && this.current(),
            'FORGE_UI_BUNDLE_REVOKED',
            'Inactive bundle registration',
        );
    }

    /** 在同步安装调用栈内支持直接调用 ui.register。异步续体应显式使用当前注册入口。 */
    invoke<T>(work: () => T): T {
        this.check();
        const previous = this.stack.bundles.installing;
        this.stack.bundles.installing = this;
        try {
            return work();
        } finally {
            this.stack.bundles.installing = previous;
        }
    }

    /** 暂存视图，整批成功前不对外发布。 */
    readonly register: ViewRegistrar<TNode>['register'] = (descriptor) => {
        this.check();
        return this.stack.register(descriptor, this.staged);
    };

    /** 让分包安装作用域在提交冲突时也能回滚。 */
    onRollback(cleanup: () => void) {
        this.rollbacks.push(cleanup);
    }

    /** 发布前一次性校验全部键，避免覆盖并行提交或直接注册的视图。 */
    commit() {
        this.check();
        for (const id of this.staged.keys()) {
            forgeInvariant(
                !this.stack.descriptors.has(id),
                'FORGE_UI_DUPLICATE_VIEW',
                'View already registered: ' + id,
            );
        }
        for (const [id, registration] of this.staged) this.stack.descriptors.set(id, registration);
        this.rollbacks.length = 0;
    }

    /** 失效原入口并清除临时引用。 */
    finish() {
        this.finished = true;
        this.staged.clear();
        for (const cleanup of this.rollbacks.reverse()) this.stack.cleanup(cleanup);
        this.rollbacks.length = 0;
    }
}

/** 前缀只负责选择加载器。每次注册和安装各自持有独立身份。 */
export class WindowBundles<TNode extends RuntimeNode> {
    private readonly entries = new Map<string, Entry<TNode>>();
    /** 仅在同步执行安装回调时设置。 */
    installing?: BundleViews<TNode>;

    constructor(private readonly stack: WindowStackState<TNode>) {}

    /** 返回只撤销本次注册的句柄，即便相同函数被再次注册也不会误删。 */
    register(prefix: string, loader: BundleLoader<TNode>): Disposable {
        forgeInvariant(!this.stack.disposed, 'FORGE_UI_DISPOSED', 'UIManager is disposed');
        forgeInvariant(prefix.length > 0, 'FORGE_UI_BUNDLE_PREFIX_INVALID', 'viewIdPrefix must be non-empty');
        const entry = { prefix, loader };
        this.entries.set(prefix, entry);
        return {
            dispose: () => {
                if (this.entries.get(prefix) === entry) this.entries.delete(prefix);
            },
        };
    }

    /** 最长前缀优先，同一次注册下的在途加载共享一个任务。 */
    load(id: string) {
        let match: Entry<TNode> | undefined;
        for (const entry of this.entries.values()) {
            if (id.startsWith(entry.prefix) && (!match || entry.prefix.length > match.prefix.length)) match = entry;
        }
        if (!match) return undefined;
        const entry = match;
        const current = () => this.entries.get(entry.prefix) === entry;
        const joined = !!entry.pending;
        entry.pending ??= Promise.resolve().then(async () => {
            const views = new BundleViews(this.stack, entry, current);
            try {
                await views.invoke(() => entry.loader(views));
                views.commit();
            } finally {
                entry.pending = undefined;
                views.finish();
            }
        });
        return { joined, task: entry.pending, current };
    }

    /** 撤销全部加载器和仍未提交的安装。 */
    dispose() {
        this.entries.clear();
    }
}
