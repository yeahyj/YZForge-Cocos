import {
    AudioClip,
    AudioSource,
    Director,
    director,
    EventKeyboard,
    Input,
    input,
    isValid,
    KeyCode,
    Node,
    native,
} from 'cc';
import type { ClockDriver, ScopeContract } from '../contracts';
import { createNativeAudioBackend, type AudioBackendDriver } from './audio';
import { NativeOrderedEventBridge, type AndroidBackRouter } from './pal-native';

export function createCocosNativeEventBridge(
    clock: ClockDriver,
    owner: ScopeContract,
    eventName?: string,
): NativeOrderedEventBridge {
    const bridge = owner.own(
        new NativeOrderedEventBridge({
            clock,
            scheduleNextSafeFrame(callback) {
                director.once(Director.EVENT_BEFORE_UPDATE, callback);
                return () => director.off(Director.EVENT_BEFORE_UPDATE, callback);
            },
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

/**
 * Binds Cocos `KeyCode.MOBILE_BACK` (Android physical back key) to `AndroidBackRouter`.
 */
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

/**
 * Creates a Cocos `AudioSource` voice-pool backend for APK / iOS Native & Web builds.
 */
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
                endedCb?.();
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
            backend.dispose();
            if (isValid(audioRoot, true)) audioRoot.destroy();
        },
    };
}
