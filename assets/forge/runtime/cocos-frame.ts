import { Director, director } from 'cc';
import type { ScopeContract } from '../contracts';

const frameEvents = {
    beforeUpdate: Director.EVENT_BEFORE_UPDATE,
    update: Director.EVENT_AFTER_UPDATE,
    layout: Director.EVENT_BEFORE_DRAW,
    afterDraw: Director.EVENT_AFTER_DRAW,
} as const;

/** 帧回调时机：beforeUpdate 在更新前，update 在更新后，layout 在绘制前，afterDraw 在绘制后。 */
export type CocosFramePhase = keyof typeof frameEvents;

/** 在指定阶段每帧执行 tick，随 owner 自动解绑，也可调用返回的函数提前取消。 */
export function onCocosFrame(phase: CocosFramePhase, tick: () => void, owner: ScopeContract): () => void {
    const event = frameEvents[phase];
    return owner.listen<void>((listener) => {
        director.on(event, listener);
        return () => director.off(event, listener);
    }, tick);
}

/** 在下一次指定帧阶段执行一次 tick，返回函数可在触发前取消。 */
export function onceCocosFrame(phase: CocosFramePhase, tick: () => void): () => void {
    const event = frameEvents[phase];
    // Cocos identifies a listener by function identity. Each registration needs its own callback.
    const listener = () => tick();
    director.once(event, listener);
    return () => director.off(event, listener);
}
