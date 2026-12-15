// 框架内核、宿主和业务分包共用的生命周期、信号、时钟与存档契约。

// 同步回调及公共类型

/** 在类型检查时排除 PromiseLike，供要求同步完成的回调使用。 */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

/** 限制 effect 的返回类型，回调与它返回的清理函数都必须同步。 */
export type DisallowAsyncEffectReturn<R> = [R] extends [PromiseLike<unknown>]
    ? never
    : R extends (...args: never[]) => infer C
      ? [C] extends [PromiseLike<unknown>]
          ? never
          : R
      : R;

/** 同步执行一次并返回 R 的回调类型。 */
export type SyncFn<R = void> = () => NotPromise<R>;

/** 根据当前值同步计算下一值，常用于 signal.update。 */
export type SyncUpdater<T, R = T> = (value: T) => NotPromise<R>;

/** 可以交给 scope.own 管理生命周期的资源句柄。 */
export interface Disposable {
    /** 释放该句柄持有的资源。具体释放内容取决于实现。 */
    dispose(): void;
}

/** TypeScript 允许将返回 Promise 的函数赋给 void 回调，托管时仍需检查资源实际声明的返回类型。 */
export type SyncDisposable<D extends Disposable> =
    Extract<ReturnType<D['dispose']>, PromiseLike<unknown>> extends never ? D : never;

// 作用域与资源清理

/** 诊断用的作用域树快照，可排查界面关闭后仍存活的监听或任务。 */
export interface ScopeSnapshot {
    /** 作用域实例编号。 */
    readonly id: number;
    /** 创建时提供的调试名称。 */
    readonly label: string;
    /** 是否已经开始销毁。 */
    readonly disposed: boolean;
    /** 已登记的清理函数数目。 */
    readonly cleanupCount: number;
    /** 正在跟踪的异步操作数。 */
    readonly inFlightCount: number;
    /** 各个子作用域的快照。 */
    readonly children: readonly ScopeSnapshot[];
}

/** 作用域统一管理页面或任务的生命周期。用 own 托管资源、onDispose 注销监听。销毁时先处理子作用域，再逆序执行本层清理。 */
export interface ScopeContract extends Disposable {
    /** 当前作用域的实例编号。 */
    readonly id: number;
    /** 调试用名称，例如 shop 或 battle。 */
    readonly label: string;
    /** 开始销毁后即为 true，可据此拦截迟到的回调。 */
    readonly disposed: boolean;
    /** 仍在等待完成的异步操作数量。 */
    readonly inFlightCount: number;

    /** 创建随当前作用域一同销毁的子作用域，label 用于诊断。 */
    child(label: string): ScopeContract;

    /** 登记同步清理函数，返回的函数可撤销这次登记。 */
    onDispose<R = void>(cleanup: SyncFn<R>): () => void;

    /** 托管只会同步释放的对象，返回原对象。 */
    own<D extends Disposable>(resource: SyncDisposable<D>): D;

    /** 传入会返回解绑函数的事件订阅器和处理函数，作用域销毁时自动解绑。 */
    listen<E = void>(subscribe: (handler: (event: E) => void) => () => void, handler: (event: E) => void): () => void;

    /** 仍存活时同步执行 mutation 并返回 true，已经销毁时返回 false。 */
    commit<R = void>(mutation: SyncFn<R>): boolean;

    /** 跟踪已启动的 Promise 直至底层任务结束。成功结果若到达得太晚，先交给 onLateResolve 回收，再以 FORGE_SCOPE_DISPOSED 拒绝。底层失败会传回原异常。 */
    guardAsync<T>(task: Promise<T>, onLateResolve?: (value: T) => void, label?: string): Promise<T>;

    /** 等待本作用域跟踪的异步操作结束，适用于测试及退出流程。 */
    whenSettled(): Promise<void>;

    /** 读取子作用域、清理函数和在途任务的诊断快照。 */
    inspect(): ScopeSnapshot;
}

// 响应式状态、派生值与订阅

/** 保存一个可追踪的值。在 computed 或 effect 中用 `value()` 读取会建立依赖，临时查看用 `value.peek()`。 */
export interface ReadonlySignal<T> {
    /** 读取当前值，并为正在执行的 computed 或 effect 记录依赖。 */
    (): T;
    /** 读取当前值，跳过依赖收集。 */
    peek(): T;
    /** 监听值变化，回调中重新读取值。返回解绑函数，也可传入 scope 自动解绑。 */
    subscribe<R = void>(listener: SyncFn<R>, scope?: ScopeContract): () => void;
    /** 值发生有效变化后递增的修订号。 */
    readonly version: number;
}

/** 可写信号。Store 用 set 写入新值，或用 update 基于当前值计算下一值。 */
export interface Signal<T> extends ReadonlySignal<T> {
    /** 写入新值，相等的值会按比较规则合并。 */
    set(next: NotPromise<T>): void;
    /** 把当前值交给同步回调，用其返回值更新信号。 */
    update(updater: SyncUpdater<T, T>): void;
}

/** 根据其他信号派生并缓存结果，读取时自动追踪上游依赖。 */
export interface Computed<T> extends ReadonlySignal<T> {
    /** 标识该信号是计算结果。 */
    readonly isComputed: true;
}

/** 已注册的响应式副作用句柄，可调用 dispose 停止订阅。 */
export interface EffectHandle extends Disposable {
    /** 该副作用是否仍在跟踪变化。 */
    readonly active: boolean;
}

/** 副作用重新执行或被销毁时运行的同步清理函数。 */
export type EffectCleanup = () => void;

/** 在 effect 回调内部登记本次执行对应的清理函数。 */
export type EffectCleanupRegistrar = <C = void>(cleanup: SyncFn<C>) => void;

/** 读取依赖并同步执行副作用，可返回清理函数或使用 onCleanup 登记清理。 */
export type EffectFn<R extends void | EffectCleanup = void | EffectCleanup> = (
    onCleanup: EffectCleanupRegistrar,
) => R & DisallowAsyncEffectReturn<R>;

/** 指定信号的相等比较和诊断名称。 */
export interface SignalOptions<T> {
    /** 返回 true 表示新旧值等价，默认使用 Object.is。 */
    readonly equals?: (a: T, b: T) => boolean;
    /** 为信号预留的可读标识。当前内核只使用 equals 参与更新判定。 */
    readonly label?: string;
}

// 设备时间、游戏日、固定步长及整秒计时

/** 框架对宿主时钟的要求。日历用设备时间或服务端校时，测量经过时间使用单调时钟。 */
export interface ClockDriver {
    /** 设备当前 UTC 时间戳，单位毫秒，用户校时可能改变它。 */
    deviceNowMs(): number;
    /** 当前时钟世代内的单调毫秒读数，适合测量经过时间。 */
    monotonicMs(): number;
    /** 时钟世代编号，跨世代的单调读数不能直接相减。 */
    readonly epoch: number;
    /** 应用当前是否处于后台。 */
    readonly background: boolean;
    /** 宿主的单调时钟是否在后台继续累计。 */
    readonly continuesInBackground: boolean;
    /** 按给定毫秒延时安排一次唤醒，返回取消函数。长等待可能分段唤醒，回调应按时钟重算剩余时间。 */
    wake(callback: () => void, afterMs: number): () => void;
    /** 订阅前后台或时钟世代变化，返回解绑函数。 */
    onStateChange(callback: () => void): () => void;
}

/** 活动周期的粒度，可选择天、周、月或年。 */
export type CalendarUnit = 'day' | 'week' | 'month' | 'year';

/** 活动日期的统一口径，决定每日补给等玩法何时进入新周期。 */
export interface CalendarRules {
    /** 相对 UTC 的固定偏移分钟数，范围 −840 至 840，东八区填 480。 */
    readonly offsetMinutes?: number;
    /** 每周首日，0 表示星期日，默认 1 即星期一。 */
    readonly weekStartsOn?: number;
    /** 当地午夜后的重置分钟数，范围 0 至 1439，例如 240 表示凌晨四点。 */
    readonly resetMinute?: number;
}

/** 一次服务端校时样本，用服务端 UTC 时间与网络往返耗时估算当前时间。 */
export interface ServerClockSample {
    /** 服务端返回的 UTC 毫秒时间戳。 */
    readonly serverUtcMs: number;
    /** 该次请求的往返耗时，单位毫秒。 */
    readonly rttMs: number;
}

/** 为每日、每周活动提供经过校时的 UTC 时间及可订阅的游戏日期键。 */
export interface CalendarClockContract extends Disposable {
    /** 估算当前 UTC 毫秒。首次校时前读取设备时钟。校时后按单调时间推进，跨时钟世代时按设备经过时间衔接。 */
    nowMs(): number;
    /** 当前时钟世代是否持有有效的服务端锚点。 */
    readonly anchored: boolean;
    /** 按重置规则计算的游戏日期键，读取 dayKey() 可驱动每日资格。 */
    readonly dayKey: ReadonlySignal<string>;
    /** 补齐默认值后的时区、周起点与重置规则。 */
    readonly rules: Required<CalendarRules>;
    /** 以服务端样本校准时间，并立即检查是否跨越游戏日。 */
    syncAnchor(sample: ServerClockSample): void;
    /** 立即重新计算并返回日期键，宿主回到前台时也会触发。 */
    refreshBoundary(): string;
    /** 订阅进入新游戏日的事件，传入作用域管理订阅，返回值可提前解绑。 */
    onDayChange(listener: (newDayKey: string, observedAtMs: number) => void, scope: ScopeContract): () => void;
}

/** 一帧真实时间折算出的固定步模拟计划。 */
export interface SimStepResult {
    /** 本帧需要执行的固定步次数。 */
    readonly steps: number;
    /** 本帧因补算上限舍弃的整步数，不包含留到下一帧的不足一步部分。 */
    readonly droppedSteps: number;
    /** 每个固定步代表的模拟毫秒数。 */
    readonly fixedDeltaMs: number;
    /** 两步之间的渲染插值比例，范围为 0（含）到 1（不含）。 */
    readonly alpha: number;
    /** 自重置以来累计推进的模拟毫秒数。 */
    readonly elapsedSimMs: number;
    /** 自重置以来累计执行的固定步数。 */
    readonly tickCount: number;
}

/** 把前台真实帧间隔转换为固定步数。调用方按 steps 推进模拟，按 alpha 做表现插值。 */
export interface FixedStepClockContract {
    /** 每一步的模拟时长，单位毫秒。 */
    readonly fixedDeltaMs: number;
    /** 当前模拟时间倍率。 */
    readonly timeScale: number;
    /** 当前是否暂停。 */
    readonly paused: boolean;
    /** 剩余的未缩放顿帧时间，单位毫秒。 */
    readonly hitstopRemainingMs: number;
    /** 累计模拟毫秒数。 */
    readonly elapsedSimMs: number;
    /** 累计固定步数。 */
    readonly tickCount: number;
    /** 自重置以来累计舍弃的整步数。 */
    readonly droppedSteps: number;
    /** 暂停或恢复模拟累积。 */
    setPaused(paused: boolean): void;
    /** 设置模拟时间倍率，0 表示停止推进。 */
    setTimeScale(scale: number): void;
    /** 按作用域暂停该时钟，所有暂停方都解除后才可继续。返回提前解除函数。 */
    pause(owner: ScopeContract): () => void;
    /** 临时倍率叠乘到基础倍率上，最终不超过 32，返回提前解除函数。 */
    multiplyTimeScale(factor: number, owner: ScopeContract): () => void;
    /** 冻结模拟指定的前台真实毫秒数，用于命中停顿。 */
    hitstop(durationMs: number): void;
    /** 传入本帧真实经过的毫秒数，得到需要执行的步数及插值比例。 */
    step(realDeltaMs: number): SimStepResult;
    /** 清空累积时间与步数，开始新一轮计时。 */
    reset(): void;
}

/** 为多个 UI 倒计时共享一次整秒唤醒。 */
export interface SecondTickerContract extends Disposable {
    /** 最近一次广播的 UTC 整秒数。只有通过 ticker.subscribe 登记回调才会启动整秒唤醒。 */
    readonly second: ReadonlySignal<number>;
    /** 当前订阅该定时器的回调数量。 */
    readonly subscriberCount: number;
    /** 按整秒回调当前毫秒时间和整秒数。订阅随 scope 解绑，后台或没有订阅者时停止唤醒。 */
    subscribe(callback: (nowMs: number, wholeSecond: number) => void, scope: ScopeContract): () => void;
}

// 键值存档与收据账本

/** 同步字符串存储适配器。小游戏、本机存储和测试内存盘均可实现此接口。 */
export interface StorageBackend {
    /** 透明包装器沿用原后端的标识，共享命名空间与预算。必须同步原样转发键值，映射键名或编码值的后端需独立标识。 */
    readonly storageIdentity?: object;
    /** 读取原始字符串，键不存在时返回 null。 */
    getItem(key: string): string | null;
    /** 同步写入字符串，写入失败须抛出错误。 */
    setItem(key: string, value: string): void;
    /** 同步移除指定原始键。 */
    removeItem(key: string): void;
}

/**
 * 一项存档的类型契约。为每个键定义稳定 ID、版本、默认值和校验函数，再传给存储的 read、get 或 set。
 *
 * @example
 * ```ts
 * const musicEnabled: PersistKey<boolean> = {
 *     id: 'settings.music', version: 1, defaultValue: () => true,
 *     validate: (value): value is boolean => typeof value === 'boolean',
 * };
 * store.set(musicEnabled, false);
 * const enabled = store.get(musicEnabled);
 * ```
 */
export interface PersistKey<T> {
    /** 经济资格等关键记录使用 newest 比较双槽序号，同序冲突时返回 corrupted。普通偏好默认优先主槽。 */
    readonly readMode?: 'primary' | 'newest';
    /** 命名空间内的稳定标识，业务键以普通字符开头。 */
    readonly id: string;
    /** 当前数据格式版本，从正整数开始。 */
    readonly version: number;
    /** 为缺失存档创建默认值。普通偏好的 get 遇到损坏也会使用它，需辨别原因时用 read。 */
    readonly defaultValue: () => T;
    /** 在读入或写出边界判断数据是否符合该键的类型。 */
    readonly validate: (value: unknown) => value is T;
    /** 按旧版本号索引的迁移函数，每次把数据升级一个版本。 */
    readonly migrations?: Readonly<Record<number, (value: unknown) => unknown>>;
}

/** loaded 为正常读取，migrated 为完成迁移，recovered 为来自备份，defaulted 为原本缺失。corrupted 和 incompatible 分别表示损坏与版本过新，两者都没有 value。 */
export type PersistReadResult<T> =
    | {
          /** 已取得业务值，按状态可区分直接读出、完成迁移、备份恢复或使用默认值。 */
          readonly status: 'loaded' | 'migrated' | 'recovered' | 'defaulted';
          /** 已校验并可使用的业务值。 */
          readonly value: T;
          /** 此次有效读取对应的版本序号，供区分后续写入。 */
          readonly seq: number;
      }
    | {
          /** corrupted 表示可用槽位均无法恢复，incompatible 表示存档版本高于当前代码支持的版本。 */
          readonly status: 'corrupted' | 'incompatible';
      };

/** 一项刷盘失败的记录，调用方据此决定何时重试。 */
export interface PersistFlushFailure {
    /** 相对于本次刷盘根命名空间的键路径。 */
    readonly keyId: string;
    /** 底层存储或数据校验返回的错误。 */
    readonly error: unknown;
}

/** 一次同步刷盘的结果，可逐项处理失败的键。 */
export interface PersistFlushReport {
    /** 已成功写入的相对键路径。 */
    readonly flushedKeys: readonly string[];
    /** 未写入的键及各自错误，脏值会保留以供稍后重试。 */
    readonly failures: readonly PersistFlushFailure[];
}

/** 音量、设置等键值存档的统一接口。PersistStore 合并同帧修改，ImmediatePersistStore 每次写入立即刷盘。需要区分缺失与损坏时用 read。 */
export interface PersistStoreContract extends Disposable {
    /** 此存储当前管理的待写键数。PersistStore 包含它管理的子命名空间。 */
    readonly pendingCount: number;
    /** 打开隔离的子命名空间，例如按玩家或功能分组。 */
    in(namespace: string): PersistStoreContract;
    /** 读取值与恢复状态，业务可区分缺失、损坏及版本过新。 */
    read<T>(key: PersistKey<T>): PersistReadResult<T>;
    /** 便捷取值，普通键损坏时回退默认值，版本过新时抛错。 */
    get<T>(key: PersistKey<T>): T;
    /** 根据键定义校验并更新值。具体实例决定在帧末、当前调用或事务提交时写入磁盘。 */
    set<T>(key: PersistKey<T>, value: T): void;
    /** 同步刷盘并返回逐键报告，传 false 只处理当前命名空间。 */
    flush(includeDescendants?: boolean): PersistFlushReport;
    /** 移除该键的主槽、备份与本地待写值。 */
    remove<T>(key: PersistKey<T>): void;
}

/** 收据所处阶段，pending 待核对，committed 已提交，cancelled 已明确取消。 */
export type ReceiptStatus = 'pending' | 'committed' | 'cancelled';

/** 核对待处理收据时可选择提交新状态、丢弃记录、保留待查或记录取消。 */
export type ReceiptDecision<TState> =
    | {
          /** 把 nextState 与已完成收据一同提交。 */
          action: 'commit';
          /** 同意提交这笔待处理订单后应写入的新业务状态。 */
          nextState: TState;
      }
    | {
          /** 从账本移除这条待处理记录。 */
          action: 'discard';
      }
    | {
          /** 当前证据不足，保留原订单等待下次查询。 */
          action: 'keep';
      }
    | {
          /** 将原订单记为已取消并保留对应收据。 */
          action: 'cancel';
      };

/** 一笔订单的持久化收据，包含幂等标识、原始业务载荷与处理状态。 */
export interface ReceiptRecord<TPayload = unknown> {
    /** 同一账本内固定的业务订单号，重试时复用。 */
    readonly orderId: string;
    /** 账本记录该次变动时的递增序号。 */
    readonly seq: number;
    /** 订单来源，例如战斗奖励或渠道支付。 */
    readonly channel: string;
    /** 本次交易对应的商品或奖励标识。 */
    readonly productId: string;
    /** 原单保存的业务数据，例如价格和实发数量。 */
    readonly payload: TPayload;
    /** 记录目前处于待处理、已提交或已取消状态。 */
    readonly status: ReceiptStatus;
    /** 创建收据时的毫秒时间戳。 */
    readonly createdAtMs: number;
    /** 成功提交时的毫秒时间戳，尚未提交时可以缺省。 */
    readonly committedAtMs?: number;
    /** 根据渠道、商品与载荷计算的校验值，用于识别同一订单携带的业务内容。 */
    readonly checksum: string;
}

/** 拉起支付或开始可重试操作前，用它保存订单的原始业务参数。 */
export interface PrepareOrderInput<TPayload = unknown> {
    /** 业务生成并可跨重启复用的订单号。 */
    readonly orderId: string;
    /** 订单来源或支付渠道。 */
    readonly channel: string;
    /** 要购买或发放的商品 ID。 */
    readonly productId: string;
    /** 该笔订单的原始报价或业务参数。 */
    readonly payload: TPayload;
    /** 可选创建时间戳，单位毫秒，便于测试。 */
    readonly nowMs?: number;
}

/** 原子发奖或扣款的输入。同一 orderId 的渠道、商品和载荷应保持一致。 */
export interface CommitOrderInput<TState, TPayload = unknown> {
    /** 重试与首次提交使用同一订单号。 */
    readonly orderId: string;
    /** 发放来源或支付渠道。 */
    readonly channel: string;
    /** 订单对应的商品 ID。 */
    readonly productId: string;
    /** 参与幂等校验的原始业务数据。 */
    readonly payload: TPayload;
    /** 可选的提交时间戳，单位毫秒。 */
    readonly nowMs?: number;
    /** 同步计算并返回新的账户状态。把外部通知放在成功提交之后。 */
    readonly applyState: (currentState: TState, receipt: ReceiptRecord<TPayload>) => NotPromise<TState>;
}

/** 收据无法确认时，用独立的到账明细确认这一笔是否已发放。 */
export interface ReceiptDeliveryEvidence {
    /** 证据对应的账本 ID。 */
    readonly ledgerId: string;
    /** 证据对应的原订单号。 */
    readonly orderId: string;
    /** already-granted 表示只补收据，not-granted 表示还需要发放。 */
    readonly delivery: 'already-granted' | 'not-granted';
}

/** 提交一笔订单后的收据和账户快照。 */
export interface ReceiptCommitOutcome<TState, TPayload = unknown> {
    /** committed 表示本次首次提交，duplicate 表示此前已提交。 */
    readonly status: 'committed' | 'duplicate';
    /** 此次返回收据的账本序号。 */
    readonly seq: number;
    /** 提交结束时的账户状态。 */
    readonly state: TState;
    /** 与该业务订单对应的持久化凭据。 */
    readonly receipt: ReceiptRecord<TPayload>;
}

/** 处理经济订单的幂等账本。使用稳定订单号提交，余额与收据一起生效，重试同一订单不会重复发奖。 */
export interface ReceiptStoreContract<TState> {
    /** 可订阅的当前账户或库存状态。 */
    readonly state: ReadonlySignal<TState>;
    /** 最近一次账本写入的序号。 */
    readonly lastSeq: number;
    /** 取得当前账户状态快照。 */
    getState(): TState;
    /** 按订单号查收据，未找到返回 undefined，已归档但无法确认时抛错。 */
    getReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined;
    /** 在 computed 或 effect 中观察指定订单，仅此订单变化才需重新查询。 */
    observeReceipt<TPayload = unknown>(orderId: string): ReceiptRecord<TPayload> | undefined;
    /** 据独立到账证据补记收据或补发并记账，重试保持幂等。 */
    reconcileOrder<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
        evidence: ReceiptDeliveryEvidence,
    ): ReceiptCommitOutcome<TState, TPayload>;
    /** 列出仍为 pending 的收据，用于启动或回前台时核对。 */
    listPending(): readonly ReceiptRecord[];
    /** 先持久保存待处理订单，再调用外部支付或发放流程。 */
    prepareOrder<TPayload>(input: PrepareOrderInput<TPayload>): ReceiptRecord<TPayload>;
    /** 同步提交新状态与收据。相同订单返回原收据，冲突载荷会抛错。 */
    commitOrder<TPayload>(input: CommitOrderInput<TState, TPayload>): ReceiptCommitOutcome<TState, TPayload>;
    /** 与 commitOrder 同样提交，收据无法确认时返回 pending-recovery，便于外围事务保存待核对数据。 */
    tryCommitOrder<TPayload>(
        input: CommitOrderInput<TState, TPayload>,
    ): ReceiptCommitOutcome<TState, TPayload> | { readonly status: 'pending-recovery' };
    /** 逐笔同步处理待查单，返回本次核对后新提交的收据。 */
    reconcilePending(
        resolver: (pending: ReceiptRecord, currentState: TState) => NotPromise<ReceiptDecision<TState>>,
        nowMs?: number,
    ): readonly ReceiptRecord[];
}
