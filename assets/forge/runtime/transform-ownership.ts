import { ForgeError, forgeInvariant } from '../core/errors.ts';
import type { ScopeContract } from '../contracts';

/** 可以独占修改的变换字段：位置、缩放、透明度。 */
export type TransformField = 'position' | 'scale' | 'opacity';
/** 由目标实例和字段组成的一项动画写入声明。 */
export interface TransformTarget {
    /** 正在动画或布局的对象实例。 */
    readonly target: object;
    /** 本次修改的位置、缩放或透明度字段。 */
    readonly field: TransformField;
}
/** 在动画持有变换字段期间控制写入的句柄。 */
export interface TransformLease {
    /** 同步执行租约拥有者的修改，并返回回调结果。 */
    write<T>(change: () => T): T;
    /** 释放占用，让后续动画可以接管这些字段。 */
    release(): void;
}
const free: TransformLease = { write: (change) => change(), release: () => {} };
const names: Record<TransformField, readonly string[]> = {
    position: ['position', 'worldPosition', 'setPosition', 'setWorldPosition'],
    scale: ['scale', 'worldScale', 'setScale', 'setWorldScale'],
    opacity: ['opacity'],
};

/** 在调试时检查布局和动画是否同时写入同一对象字段。 */
export class TransformOwnership {
    private readonly owners = new WeakMap<object, Map<TransformField, symbol>>();
    private writing?: symbol;
    /** 传 false 可关闭运行时写入检查。 */
    constructor(private readonly enabled = true) {}
    /** 为给定目标字段申请独占写入权，label 用于定位冲突，owner 结束时自动归还。 */
    claim(targets: readonly TransformTarget[], label: string, owner: ScopeContract): TransformLease {
        if (!this.enabled) return free;
        forgeInvariant(!owner.disposed, 'FORGE_SCOPE_DISPOSED', 'Transform owner has been disposed');
        const token = Symbol(label);
        for (const { target, field } of targets)
            forgeInvariant(
                !this.owners.get(target)?.has(field),
                'FORGE_VIEW_PROPERTY_CONFLICT',
                'Transform already owned: ' + field,
                { owner: label, field },
            );
        const undo: Array<() => void> = [];
        let active = true;
        let detach: () => void = () => {};
        const release = () => {
            if (!active) return;
            active = false;
            detach();
            for (let i = undo.length - 1; i >= 0; i--) undo[i]();
            undo.length = 0;
        };
        try {
            for (const { target, field } of targets) {
                const fields = this.owners.get(target) ?? new Map<TransformField, symbol>();
                this.owners.set(target, fields);
                fields.set(field, token);
                undo.push(() => {
                    fields.delete(field);
                    if (!fields.size) this.owners.delete(target);
                });
                const check = () => {
                    if (this.writing !== token)
                        throw new ForgeError(
                            'FORGE_VIEW_PROPERTY_CONFLICT',
                            'Cannot overwrite ' + field + ' while owned by ' + label,
                            { field, owner: label },
                        );
                };
                for (const name of names[field]) this.watch(target, name, check, undo);
            }
            detach = owner.onDispose(release);
        } catch (error) {
            release();
            throw error;
        }
        return {
            release,
            write: <T>(change: () => T): T => {
                forgeInvariant(active, 'FORGE_TRANSFORM_RELEASED', 'Transform lease released: ' + label);
                const previous = this.writing;
                this.writing = token;
                try {
                    return change();
                } finally {
                    this.writing = previous;
                }
            },
        };
    }
    private watch(target: object, name: string, check: () => void, undo: Array<() => void>): void {
        const own = Object.getOwnPropertyDescriptor(target, name);
        if ((own && !own.configurable) || (!own && !Object.isExtensible(target))) return;
        let desc = own;
        for (let parent = Object.getPrototypeOf(target); !desc && parent; parent = Object.getPrototypeOf(parent))
            desc = Object.getOwnPropertyDescriptor(parent, name);
        if (!desc) return;
        let updated = desc.value;
        let wrapper: PropertyDescriptor;
        if (typeof desc.value === 'function') {
            const method = desc.value as (...args: unknown[]) => unknown;
            wrapper = {
                value: function (this: unknown, ...args: unknown[]) {
                    check();
                    return method.apply(this, args);
                },
                writable: desc.writable,
            };
        } else if (desc.set) {
            const setter = desc.set;
            wrapper = {
                get: desc.get,
                set: function (this: unknown, value: unknown) {
                    check();
                    setter.call(this, value);
                },
            };
        } else if (own && desc.writable) {
            wrapper = {
                get: () => updated,
                set: (value) => {
                    check();
                    updated = value;
                },
            };
        } else return;
        Object.defineProperty(target, name, { ...wrapper, configurable: true, enumerable: desc.enumerable });
        undo.push(() => {
            if (!own) Reflect.deleteProperty(target, name);
            else
                Object.defineProperty(
                    target,
                    name,
                    Object.prototype.hasOwnProperty.call(own, 'value') && typeof own.value !== 'function'
                        ? { ...own, value: updated }
                        : own,
                );
        });
    }
}
