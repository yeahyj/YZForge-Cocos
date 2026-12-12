import { native, sys } from 'cc';
import { BYTEDANCE, WECHAT } from 'cc/env';
import { onceCocosFrame } from './cocos-frame.ts';
import {
    createResourcePolicy,
    miniGameMemoryWarnings,
    nativeMemoryWarnings,
    type ResourcePolicyOptions,
} from './resource-policy.ts';

function hostMemoryWarnings(): ResourcePolicyOptions['subscribeMemoryWarning'] {
    type Mini = Parameters<typeof miniGameMemoryWarnings>[0];
    const host = globalThis as typeof globalThis & { wx?: Mini; tt?: Mini };
    if (WECHAT || BYTEDANCE) return miniGameMemoryWarnings(WECHAT ? host.wx : host.tt);
    return sys.isNative ? nativeMemoryWarnings(native?.jsbBridgeWrapper) : false;
}

/** Creator 自动提供帧调度和可用的宿主告警接口。原生层通过 JSB 事件转发。 */
export function createCocosResourcePolicy(options: ResourcePolicyOptions = {}) {
    return createResourcePolicy({
        ...options,
        scheduleFrame: options.scheduleFrame ?? ((tick) => onceCocosFrame('beforeUpdate', tick)),
        subscribeMemoryWarning: options.subscribeMemoryWarning ?? hostMemoryWarnings(),
    });
}
