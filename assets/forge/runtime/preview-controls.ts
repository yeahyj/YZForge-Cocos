import { PREVIEW } from 'cc/env';
import type { Node } from 'cc';
import type { ScopeContract } from '../contracts';
import type { UIManager } from './ui-manager';
import type { PreviewMonitor } from './preview-snapshot';

/** 稳定的回放地址。item 仅用于同一视图内重复的列表项。 */
export interface ControlAddress {
    readonly view: string;
    readonly control: string;
    readonly item?: string;
}
type Item = { key: string; detach: () => void };
const items = PREVIEW ? new WeakMap<Node, Item>() : undefined;

/** 在列表项根上登记静态业务键。复用时重新绑定，禁止传入玩家数据。发布构建不登记。 */
export function bindPreviewItem(node: Node, key: string | number, owner: ScopeContract): void {
    if (!PREVIEW || !items) return;
    items.get(node)?.detach();
    items.delete(node);
    const item: Item = {
        key: String(key),
        detach: owner.onDispose(() => {
            if (items.get(node) === item) items.delete(node);
        }),
    };
    items.set(node, item);
}

export type LookupControls = ReturnType<typeof indexControls>;

/** 同一轮查询只读取一次栈。最近的窗口根决定归属，输入锁对录制、回放与检查一致生效。 */
export function indexControls(
    ui: Pick<UIManager<Node>, 'inspectMounts'>,
    monitor: Pick<PreviewMonitor, 'controlName' | 'safeId'>,
) {
    if (!PREVIEW) throw Error('Preview required');
    const readMounts = () => new Map(ui.inspectMounts().map((m) => [m.node, m]));
    const mounts = readMounts();
    function resolve(node: Node, roots = mounts) {
        let item: string | undefined;
        for (let at: Node | null = node; at; at = at.parent) {
            item ??= items?.get(at)?.key;
            const root = roots.get(at);
            if (root)
                return root.interactive
                    ? { instance: root.instance, view: root.view, control: node.name, item }
                    : undefined;
        }
        return undefined;
    }
    function safeAddress(found: ReturnType<typeof resolve>): ControlAddress | null {
        if (
            !found ||
            !monitor.controlName(found.control) ||
            !monitor.safeId(found.view) ||
            (found.item !== undefined && !monitor.safeId(found.item))
        )
            return null;
        const { view, control, item } = found;
        return { view, control, ...(item === undefined ? {} : { item }) };
    }
    return {
        describe(node: Node) {
            return safeAddress(resolve(node));
        },
        /** 实例编号只用于本次点击。松开时重新读取挂载根和行键，以识别节点复用。 */
        capture(node: Node) {
            const before = resolve(node);
            if (!before) return null;
            return {
                instance: before.instance,
                address: safeAddress(before),
                isCurrent() {
                    const now = resolve(node, readMounts());
                    return (
                        now?.instance === before.instance &&
                        now.view === before.view &&
                        now.control === before.control &&
                        now.item === before.item
                    );
                },
            };
        },
        matches(node: Node, target: string | ControlAddress) {
            const found = resolve(node);
            return (
                !!found &&
                (typeof target === 'string'
                    ? found.control === target
                    : found.control === target.control &&
                      found.view === target.view &&
                      (target.item === undefined || target.item === found.item))
            );
        },
    };
}
