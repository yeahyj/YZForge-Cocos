import { ForgeError } from '../core/errors.ts';
import type { ScopeContract } from '../contracts';
import { createOperationController, type HttpAbortSignal } from './http.ts';
import { SdkError } from './sdk-contracts.ts';
import { scopeDisposedError } from './sdk-lifecycle.ts';
import type { ChannelSdkSession } from './channel-sdk-session';

interface InvocationOptions {
    readonly consent?: string;
    readonly timeoutMs?: number;
    readonly immediate?: boolean;
}

/** 同一会话中的渠道调用。业务等待受超时和作用域约束，底层任务则一直追踪到物理结束。 */
export class SdkInvocations {
    private readonly active = new Set<(reason: unknown) => void>();
    private readonly physical = new Set<Promise<void>>();

    constructor(private readonly sdk: ChannelSdkSession) {}

    inspect() {
        const reward = this.sdk.rewarded.state.peek();
        const pending = this.active.size + Number(reward === 'loading' || reward === 'showing');
        return Object.freeze({ pending, physical: this.physical.size });
    }

    /** 在已就绪的会话中执行渠道请求。 */
    invoke<T>(
        owner: ScopeContract,
        action: (signal: HttpAbortSignal) => Promise<T>,
        options: InvocationOptions = {},
    ): Promise<T> {
        if (owner.disposed) return Promise.reject(scopeDisposedError(owner));
        if (this.sdk.owner.disposed || this.sdk.operations.isClosed)
            return Promise.reject(scopeDisposedError(this.sdk.owner));
        if (this.sdk.operations.phase !== 'ready')
            return Promise.reject(new SdkError('SDK_NOT_READY', 'SDK 尚未完成初始化'));
        return owner.guardAsync(
            this.run(
                owner,
                action,
                options.timeoutMs ?? this.sdk.config.sdk.timeoutMs,
                options.consent ?? 'sdk.operation',
                options,
            ),
            undefined,
            'sdk',
        );
    }

    /** 同步发起要求用户手势的渠道调用，保留与普通调用相同的清理语义。 */
    invokeImmediate<T>(
        owner: ScopeContract,
        action: (signal: HttpAbortSignal) => Promise<T>,
        timeoutMs?: number,
    ): Promise<T> {
        return this.invoke(owner, action, { timeoutMs, immediate: true });
    }

    /** 启动阶段与就绪阶段共用同一条超时、取消和结果处理路径。 */
    run<T>(
        owner: ScopeContract,
        action: (signal: HttpAbortSignal) => Promise<T>,
        timeoutMs: number,
        label: string,
        { consent, immediate }: InvocationOptions = {},
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const controller = createOperationController();
            let done = false;
            let detachOwner = () => {};
            let detachPrivacy = () => {};
            const finish = (success: boolean, value: unknown) => {
                if (done) return;
                done = true;
                this.active.delete(abort);
                clearTimeout(timer);
                detachOwner();
                detachPrivacy();
                if (!success) controller.abort(value);
                controller.dispose();
                if (success) resolve(value as T);
                else reject(value);
            };
            const abort = (reason: unknown) => finish(false, reason);
            const timer = setTimeout(() => abort(new SdkError('SDK_TIMEOUT', 'SDK 调用超时')), timeoutMs);
            this.active.add(abort);
            // 会话作用域析构时统一取消所有任务，只有独立的调用方需要额外监听。
            if (owner !== this.sdk.owner) detachOwner = owner.onDispose(() => abort(scopeDisposedError(owner)));
            const start = () => {
                controller.signal.throwIfAborted();
                if (this.sdk.owner.disposed) throw scopeDisposedError(this.sdk.owner);
                return action(controller.signal);
            };
            try {
                const privacy = this.sdk.privacy;
                if (consent && privacy) {
                    privacy.assertConsented(consent);
                    detachPrivacy = privacy.status.subscribe(() => {
                        if (!privacy.consented) abort(new ForgeError('FORGE_PRIVACY_BLOCKED', '授权已撤销'));
                    }, owner);
                }
                const task = immediate ? Promise.resolve(start()) : Promise.resolve().then(start);
                void this.track(task, label).then((value) => finish(true, value), abort);
            } catch (error) {
                abort(error);
            }
        });
    }

    /** 将需要等到物理结束的操作同时登记到会话作用域。 */
    track<T>(task: Promise<T>, label: string): Promise<T> {
        const done = () => {
            this.physical.delete(barrier);
        };
        const barrier = task.then(done, done);
        this.physical.add(barrier);
        void this.sdk.owner.guardAsync(barrier, undefined, label).catch(() => {});
        return task;
    }

    cancelAll(): void {
        const error = scopeDisposedError(this.sdk.owner, 'SDK shutdown');
        for (const abort of this.active) abort(error);
    }

    async whenIdle(): Promise<void> {
        while (this.physical.size) await Promise.all(this.physical);
    }
}
