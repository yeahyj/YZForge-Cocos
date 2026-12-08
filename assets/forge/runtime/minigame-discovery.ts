import { SdkError, type SdkAdapter } from './sdk-contracts';
import { callbackCall, supportsDouyinShortcut, type MiniGameSdkHost } from './minigame-host';
import { isScopeDisposedError } from './sdk-lifecycle';

/** 根据抖音宿主可用方法组装侧边栏、快捷方式、游戏站和推荐流等能力。 */
export function createDiscoveryFeatures(
    platform: 'wechat' | 'douyin',
    host: MiniGameSdkHost,
): Pick<
    SdkAdapter,
    | 'checkSidebar'
    | 'navigateSidebar'
    | 'checkShortcut'
    | 'addShortcut'
    | 'openGameStation'
    | 'getGameStationProgress'
    | 'checkFeedSubscription'
    | 'requestFeedSubscription'
    | 'onFeedStatus'
    | 'storeFeedReadyAt'
    | 'reportFeedReady'
> {
    return {
        checkSidebar:
            platform === 'douyin' && host.checkScene && host.navigateToScene
                ? async (signal) =>
                      (
                          await callbackCall<{ isExist: boolean }>(signal, (callbacks) =>
                              host.checkScene!({ ...callbacks, scene: 'sidebar' }),
                          )
                      ).isExist === true
                : undefined,
        navigateSidebar:
            platform === 'douyin' && host.navigateToScene
                ? async (signal) => {
                      await callbackCall(signal, (callbacks) =>
                          host.navigateToScene!({ ...callbacks, scene: 'sidebar' }),
                      );
                  }
                : undefined,
        checkShortcut:
            platform === 'douyin' && supportsDouyinShortcut(host)
                ? async (signal) => {
                      if (!host.checkShortcut) return false;
                      const os = (host.getSystemInfoSync?.().platform ?? '').toLowerCase();
                      if (os.includes('ios')) return false;
                      try {
                          const res = await callbackCall<{ status?: { exist?: boolean; needUpdate?: boolean } }>(
                              signal,
                              (callbacks) => host.checkShortcut!(callbacks),
                          );
                          return res?.status?.exist === true && !res?.status?.needUpdate;
                      } catch (error) {
                          if (isScopeDisposedError(error) || signal.aborted) throw error;
                          return false;
                      }
                  }
                : undefined,
        addShortcut:
            platform === 'douyin' && supportsDouyinShortcut(host)
                ? (signal) => callbackCall(signal, (callbacks) => host.addShortcut!(callbacks)).then(() => undefined)
                : undefined,
        openGameStation:
            platform === 'douyin' && host.navigateToMiniProgram
                ? (appId, signal) =>
                      callbackCall(signal, (callbacks) =>
                          host.navigateToMiniProgram!({
                              ...callbacks,
                              appId: 'ttc9e5bf5856eff54001',
                              path: 'pages/circle/index?appId=' + encodeURIComponent(appId),
                          }),
                      )
                : undefined,
        getGameStationProgress:
            platform === 'douyin' && host.authorize && host.getGameClubData
                ? async (authorize, signal) => {
                      if (authorize) {
                          await callbackCall(signal, (cb) => host.authorize!({ ...cb, scope: 'scope.gameClub' }));
                      } else {
                          const settings =
                              host.getSetting &&
                              (await callbackCall<{ authSetting?: Record<string, boolean> }>(signal, (cb) =>
                                  host.getSetting!(cb),
                              ));
                          if (!settings?.authSetting?.['scope.gameClub']) {
                              throw new SdkError('SDK_PERMISSION_REQUIRED', '请点击查看游戏站任务');
                          }
                      }
                      const { data } = await callbackCall<{
                          data: { followDate?: string; todayLikeCount?: number; todayCommentCount?: number };
                      }>(signal, (cb) => host.getGameClubData!(cb));
                      return {
                          followed: Number(data.followDate) > 0,
                          likes: data.todayLikeCount ?? 0,
                          comments: data.todayCommentCount ?? 0,
                      };
                  }
                : undefined,
        checkFeedSubscription:
            platform === 'douyin' &&
            host.checkFeedSubscribeStatus &&
            host.canIUse?.('checkFeedSubscribeStatus.object.allScene')
                ? (signal) =>
                      callbackCall<{ status: boolean }>(signal, (cb) =>
                          host.checkFeedSubscribeStatus!({ ...cb, type: 'play', allScene: true }),
                      ).then((result) => result.status === true)
                : undefined,
        requestFeedSubscription:
            platform === 'douyin' &&
            host.requestFeedSubscribe &&
            host.canIUse?.('checkFeedSubscribeStatus.object.allScene')
                ? (signal) =>
                      callbackCall<{ success: boolean }>(signal, (cb) =>
                          host.requestFeedSubscribe!({ ...cb, type: 'play', allScene: true }),
                      ).then((result) => result.success === true)
                : undefined,
        onFeedStatus:
            platform === 'douyin' && host.onFeedStatusChange && host.offFeedStatusChange
                ? (listener) => {
                      const changed = (event: { type: string }) => {
                          if (event.type === 'feedEnter' || event.type === 'feedExit') listener(event.type);
                      };
                      host.onFeedStatusChange!(changed);
                      return () => host.offFeedStatusChange!(changed);
                  }
                : undefined,
        storeFeedReadyAt:
            platform === 'douyin' && host.storeFeedData
                ? (scene, contentId, readyAt, signal) =>
                      callbackCall(signal, (cb) =>
                          host.storeFeedData!({
                              ...cb,
                              scene,
                              contentID: contentId,
                              leftValue: 'timeStampMs',
                              operator: '>=',
                              rightValue: String(readyAt),
                              status: 1,
                          }),
                      )
                : undefined,
        reportFeedReady:
            platform === 'douyin' && host.reportScene
                ? (signal) => callbackCall(signal, (cb) => host.reportScene!({ ...cb, sceneId: 7001 }))
                : undefined,
    };
}
