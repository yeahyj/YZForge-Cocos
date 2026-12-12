import type { Node } from 'cc';
import { loadInstaller, type createCocosApp } from '../forge/runtime/cocos-app.ts';
import { StartPageKey, type StartContext } from '@code/shared/contracts/app-contract';

/** 本应用的独立存档前缀。 */
export const savePrefix = 'starter:v2:';

/** 首次打开时按需安装页面与说明弹窗。 */
export async function launch(app: Awaited<ReturnType<typeof createCocosApp>>, _uiRoot: Node, _initialStage: number) {
    const { ui, assets, scope: owner } = app;
    app.registerFeature(
        'lobby.',
        () => loadInstaller<StartContext<Node>>('code-lobby', 'lobby.LobbyModuleEntry'),
        (scope) => ({ scope, ui, assets }),
    );
    const result = await ui.open(StartPageKey, undefined, { owner });
    if (result.status === 'failed') throw result.error;
}
