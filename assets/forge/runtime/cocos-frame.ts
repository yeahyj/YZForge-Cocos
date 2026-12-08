import { Director, director } from 'cc';
import type { ScopeContract } from '../contracts';

const frameEvents = {
    beforeUpdate: Director.EVENT_BEFORE_UPDATE,
    update: Director.EVENT_AFTER_UPDATE,
    layout: Director.EVENT_BEFORE_DRAW,
    afterDraw: Director.EVENT_AFTER_DRAW,
} as const;

export type CocosFramePhase = keyof typeof frameEvents;

/** Runs on every matching engine frame while the owner is active. */
export function onCocosFrame(phase: CocosFramePhase, tick: () => void, owner: ScopeContract): () => void {
    const event = frameEvents[phase];
    return owner.listen<void>((listener) => {
        director.on(event, listener);
        return () => director.off(event, listener);
    }, tick);
}

/** Runs at the next occurrence of the phase. The caller can cancel its own registration. */
export function onceCocosFrame(phase: CocosFramePhase, tick: () => void): () => void {
    const event = frameEvents[phase];
    // Cocos identifies a listener by function identity. Each registration needs its own callback.
    const listener = () => tick();
    director.once(event, listener);
    return () => director.off(event, listener);
}
