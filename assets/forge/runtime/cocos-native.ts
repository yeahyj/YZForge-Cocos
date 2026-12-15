import { AudioClip, AudioSource, EventKeyboard, Input, input, isValid, KeyCode, Node, native } from 'cc';
import type { ClockDriver, ScopeContract } from '../contracts';
import { onceCocosFrame } from './cocos-frame.ts';
import { createNativeAudioBackend, type AudioBackendDriver } from './audio.ts';
import { NativeOrderedEventBridge, type AndroidBackRouter } from './pal-native.ts';

/** 创建随 owner 释放的原生事件桥。传 eventName 可接收对应 JSB 事件，并在安全帧派发。 */
export function createCocosNativeEventBridge(
    clock: ClockDriver,
    owner: ScopeContract,
    eventName?: string,
): NativeOrderedEventBridge {
    const bridge = owner.own(
        new NativeOrderedEventBridge({
            clock,
            scheduleNextSafeFrame: (callback) => onceCocosFrame('beforeUpdate', callback),
        }),
    );
    if (eventName) {
        const channel = native.jsbBridgeWrapper;
        const receive = (envelope: string) => {
            bridge.postFromNative(envelope);
        };
        channel.addNativeEventListener(eventName, receive);
        owner.onDispose(() => channel.removeNativeEventListener(eventName, receive));
    }
    return bridge;
}

/** 将 Android 物理返回键接入返回路由，返回解绑函数且随 owner 自动解除。 */
export function bindCocosAndroidBackKey<TNode>(router: AndroidBackRouter<TNode>, owner: ScopeContract): () => void {
    const onKeyDown = (event: EventKeyboard) => {
        if (event.keyCode === KeyCode.MOBILE_BACK) {
            void router.dispatchBackKey();
        }
    };
    return owner.listen<EventKeyboard>((handler) => {
        input.on(Input.EventType.KEY_DOWN, handler);
        return () => input.off(Input.EventType.KEY_DOWN, handler);
    }, onKeyDown);
}

/** 在指定父节点下创建基于 AudioSource 的音频后端，maxSfxVoices 控制音效并发上限。 */
export function createCocosAudioBackend(parentNode: Node, maxSfxVoices = 16): AudioBackendDriver {
    const audioRoot = new Node('ForgeAudioRoot');
    parentNode.addChild(audioRoot);

    const backend = createNativeAudioBackend({
        maxSfxVoices,
        warmupVoices: 4,
        createChannel: (role, index) => {
            const voiceNode = new Node(`Voice_${role}_${index}`);
            audioRoot.addChild(voiceNode);
            const src = voiceNode.addComponent(AudioSource);
            src.playOnAwake = false;
            let endedCb: (() => void) | null = null;
            const onEnded = () => {
                const notify = endedCb;
                endedCb = null;
                if (isValid(src, true)) src.clip = null;
                notify?.();
            };
            voiceNode.on(AudioSource.EventType.ENDED, onEnded);

            return {
                play(clipAsset, loop, volume, onVoiceEnded) {
                    endedCb = onVoiceEnded;
                    src.clip = clipAsset as AudioClip;
                    src.loop = loop;
                    src.volume = volume;
                    src.play();
                },
                setVolume(volume) {
                    if (isValid(src, true)) src.volume = volume;
                },
                pause() {
                    if (isValid(src, true)) src.pause();
                },
                resume() {
                    if (isValid(src, true)) src.play();
                },
                stop() {
                    endedCb = null;
                    if (isValid(src, true)) {
                        src.stop();
                        src.clip = null;
                    }
                },
                destroy() {
                    endedCb = null;
                    if (isValid(voiceNode, true)) {
                        voiceNode.off(AudioSource.EventType.ENDED, onEnded);
                        voiceNode.destroy();
                    }
                },
            };
        },
    });
    return {
        ...backend,
        dispose() {
            try {
                backend.dispose();
            } finally {
                if (isValid(audioRoot, true)) audioRoot.destroy();
            }
        },
    };
}
