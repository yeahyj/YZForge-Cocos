import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call } from './mcp.mjs';

async function until(read, label, timeout = 45000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const value = await read();
        if (value) return value;
        await delay(100);
    }
    throw Error('Timed out waiting for ' + label);
}

let url = process.env.FORGE_SMOKE_URL;
if (!url) {
    await call('get_editor_state');
    url = (await call('get_preview_mode')).data.localUrl;
    assert.ok(url, 'Enable browser preview in Creator');
}
const base = await realpath(tmpdir());
const profile = await mkdtemp(join(base, 'forge-preview-'));
const binary =
    process.env.CHROME_BIN ??
    (process.platform === 'win32'
        ? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe')
        : 'google-chrome');
const browser = spawn(
    binary,
    [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--remote-debugging-port=0',
        '--user-data-dir=' + profile,
        '--window-size=1280,900',
        'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' },
);
let ws;
const exited = new Promise((resolve) => {
    browser.once('exit', resolve);
    browser.once('error', resolve);
});
try {
    let launchError;
    exited.then((reason) => {
        launchError = reason instanceof Error ? reason : Error('Chrome exited before connecting: ' + reason);
    });
    const port = await until(() => {
        if (launchError) throw launchError;
        return readFile(join(profile, 'DevToolsActivePort'), 'utf8').then(
            (s) => s.split('\n')[0],
            () => null,
        );
    }, 'Chrome debugging port');
    const tabs = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json());
    ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
    });
    let id = 0;
    const replies = new Map();
    const unexpected = [];
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.method === 'Runtime.exceptionThrown') {
            const detail = message.params.exceptionDetails;
            unexpected.push(detail.exception?.description ?? detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            const log = message.params.args.map((arg) => arg.value ?? arg.description).join(' ');
            if (!log.includes('[FORGE_STORAGE_BUSY]') && !log.includes('Cold battle requested lobby'))
                unexpected.push(log);
        }
        const waiter = replies.get(message.id);
        if (!waiter) return;
        replies.delete(message.id);
        if (message.error) waiter.reject(Error(message.error.message));
        else waiter.resolve(message.result);
    };
    let activeSession;
    const send = (method, params = {}, sessionId = activeSession) =>
        new Promise((resolve, reject) => {
            replies.set(++id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params, sessionId }));
        });
    const evaluate = async (expression) => {
        if (unexpected.length) throw Error('Unexpected preview error: ' + unexpected.slice(0, 4).join('\n'));
        const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (value.exceptionDetails)
            throw Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
        return value.result.value;
    };
    const watchErrors = async () => {
        await send('Runtime.enable');
        // Creator 的控制台有时只转发 PromiseRejectionEvent，保留原始异常和脚本位置。
        await send('Page.addScriptToEvaluateOnNewDocument', {
            source: "addEventListener('unhandledrejection', event => console.error('Unhandled rejection', event.reason?.stack ?? event.reason), true)",
        });
    };
    await watchErrors();
    await send('Page.navigate', { url });
    await until(
        () =>
            evaluate(
                "window.cc?.director?.getScene()?.getComponentsInChildren(cc.Button).some(b=>b.node.name==='btn_shop')",
            ),
        'lobby',
    );
    const bridgeModule = new URL('../../assets/forge/runtime/cocos-bridge.ts', import.meta.url).href;
    await evaluate(`(async () => {
        const api = await System.import(${JSON.stringify(bridgeModule)});
        const { director, Director } = await System.import('cc');
        const owner = director.getScene().getComponentInChildren('boot.GameRoot').scope.child('preview-frames');
        const result = window.forgeFrameCheck = { events: [], done: false };
        let phase;
        for (const [name, event] of [
            ['beforeUpdate', Director.EVENT_BEFORE_UPDATE], ['update', Director.EVENT_AFTER_UPDATE],
            ['layout', Director.EVENT_BEFORE_DRAW], ['afterDraw', Director.EVENT_AFTER_DRAW]
        ]) director.once(event, () => { phase = name; });
        const record = name => result.events.push([name, phase]);
        const nativeBridge = api.createCocosNativeEventBridge(api.createCocosClockDriver(owner), owner);
        nativeBridge.on('sample', () => record('native'), owner);
        nativeBridge.postFromNative({ type: 'sample', payload: null });

        const other = owner.child('cancelled'), update = () => { record('update'); };
        api.onCocosFrame('update', update, other);
        api.onCocosFrame('update', update, owner);
        other.dispose();
        const layout = () => record('layout');
        const cancel = api.onceCocosFrame('layout', layout);
        api.onceCocosFrame('layout', layout);
        cancel();
        const invalidate = api.watchCocosViewport(owner, () => record('viewport'), undefined, false);
        invalidate(); invalidate();
        api.createCocosNodeHost().scheduleEndOfFrame(() => {
            record('cleanup');
            owner.dispose();
            api.onceCocosFrame('beforeUpdate', () => {
                api.onceCocosFrame('afterDraw', () => { result.done = true; });
            });
        });
    })()`);
    const phases = await until(
        () => evaluate('window.forgeFrameCheck.done && window.forgeFrameCheck.events'),
        'frame phases and subscription cancellation',
    );
    assert.deepEqual(phases, [
        ['native', 'beforeUpdate'],
        ['update', 'update'],
        ['layout', 'layout'],
        ['viewport', 'layout'],
        ['cleanup', 'afterDraw'],
    ]);
    const guideModule = new URL('../../assets/forge/runtime/GuideCutoutOverlay.ts', import.meta.url).href;
    await evaluate(`(async () => {
        const e = await System.import('cc');
        const { GuideCutoutOverlay } = await System.import(${JSON.stringify(guideModule)});
        const { onCocosFrame } = await System.import(${JSON.stringify(bridgeModule)});
        const canvas = e.director.getScene().getComponentInChildren(e.Canvas).node;
        const owner = e.director.getScene().getComponentInChildren('boot.GameRoot').scope.child('preview-guide');
        const child = (parent, name) => {
            const node = new e.Node(name);
            node.layer = parent.layer;
            parent.addChild(node);
            node.addComponent(e.UITransform).setContentSize(100, 100);
            return node;
        };
        const root = child(canvas, 'PreviewGuide'), target = child(canvas, 'PreviewTarget');
        target.addComponent(e.Button);
        const guide = root.addComponent(GuideCutoutOverlay);
        guide.visual = child(root, 'Visual');
        guide.holeMask = child(guide.visual, 'Hole').addComponent(e.Mask);
        guide.holeMask.type = e.Mask.Type.GRAPHICS_STENCIL;
        guide.holeMask.inverted = true;
        guide.shade = child(guide.holeMask.node, 'Shade').addComponent(e.Graphics);
        guide.outline = child(guide.visual, 'Outline').addComponent(e.Graphics);
        guide.messageLabel = child(guide.visual, 'Message').addComponent(e.Label);
        guide.inputShield = child(guide.visual, 'Shield');
        guide.inputShield.addComponent(e.BlockInputEvents);

        const focus = guide.begin(owner);
        const clicked = focus.waitForClick({key: 'target', value: target, scope: owner, isCurrent: () => true}, {message: '', durationMs: 50}, owner);
        const stop = onCocosFrame('afterDraw', () => target.emit(e.Button.EventType.CLICK), owner);
        clicked.then(() => {
            stop();
            focus.close();
            window.forgeGuideCheck = { visible: guide.visual.active, cleanups: owner.inspect().cleanupCount };
        }, error => { window.forgeGuideCheck = { error: String(error) }; }).finally(() => {
            owner.dispose();
            root.destroy();
            target.destroy();
        });
    })()`);
    assert.deepEqual(await until(() => evaluate('window.forgeGuideCheck'), 'guide focus and cleanup'), {
        visible: false,
        cleanups: 0,
    });
    const pageStack = () =>
        evaluate(
            "cc.director.getScene().getComponentInChildren('boot.GameRoot').uiManager.inspect().pages.map(p => p.viewId)",
        );
    const snap = () =>
        evaluate(`(() => {
        const scene = cc.director.getScene(), canvas = document.querySelector('#GameCanvas');
        const camera = scene.getComponentInChildren(cc.Canvas).cameraComponent, bounds = canvas.getBoundingClientRect();
        const buttons = Object.fromEntries(scene.getComponentsInChildren(cc.Button).filter(b=>b.node.activeInHierarchy && b.interactable).map(b=>{
            const p=camera.worldToScreen(b.node.worldPosition);
            return [b.node.name, {x: bounds.left+p.x/canvas.width*bounds.width, y: bounds.bottom-p.y/canvas.height*bounds.height}];
        }));
        const nodes = [scene], popups = [], blockers = [];
        for(let i=0;i<nodes.length;i++) {
            const n=nodes[i]; nodes.push(...n.children);
            if(n.name==='LobbyShopPopup') popups.push(n.name);
            if(n.name.startsWith('ModalBlocker_')) blockers.push({visible: (camera.visibility & n.layer)!==0, name:n.name, width:n.getComponent('cc.UITransform')?.width??0, components:n.components.map(c=>c.__classname__)});
        }
        const labels = scene.getComponentsInChildren(cc.Label).filter(l => l.node.activeInHierarchy);
        const gold = labels.find(l => l.node.name === 'lbl_gold')?.string;
        const diamonds = labels.find(l => l.node.name === 'lbl_diamonds')?.string;
        const wallet = gold !== undefined && diamonds !== undefined ? '金币: ' + gold + '   钻石: ' + diamonds : undefined;
        return {buttons,popups,blockers,wallet,gold,diamonds};
    })()`);
    const click = async (point) => {
        assert.ok(point, 'Missing interactive button');
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    };
    // Place the existing opener over a free corner of the eventual scrim in this disposable preview.
    // Count the raw Cocos Button event as well as the application's navigation result.
    await evaluate(`(() => {
        const scene = cc.director.getScene(), camera = scene.getComponentInChildren(cc.Canvas).cameraComponent;
        const node = scene.getComponentsInChildren(cc.Button).find(b => b.node.name === 'btn_shop').node;
        const canvas = document.querySelector('#GameCanvas'), screen = camera.worldToScreen(node.worldPosition);
        // Creator 预览画布可能宽于浏览器。只在画布和可见窗口的交集内选取遮罩测试点。
        const bounds = canvas.getBoundingClientRect();
        const left = Math.max(bounds.left, 0), right = Math.min(bounds.right, innerWidth);
        const top = Math.max(bounds.top, 0), bottom = Math.min(bounds.bottom, innerHeight);
        screen.x = (left + (right - left) * 0.12 - bounds.left) * canvas.width / bounds.width;
        screen.y = (bounds.bottom - top - (bottom - top) * 0.08) * canvas.height / bounds.height;
        const world = camera.screenToWorld(screen);
        node.setWorldPosition(world.x, world.y, node.worldPosition.z);
        window.forgeShopClicks = 0;
        node.on(cc.Button.EventType.CLICK, () => window.forgeShopClicks++);
    })()`);
    const home = await snap();
    assert.match(home.wallet, /金币: 50/);
    await click(home.buttons.btn_shop);
    await until(() => evaluate('window.forgeShopClicks > 0'), 'shop button click', 3000);
    await until(async () => (await snap()).popups.length === 1, 'shop popup', 12000);
    assert.deepEqual(
        await evaluate(`(() => {
        const view = cc.director.getScene().getComponentInChildren('lobby.LobbyShopPopup');
        return [view.resolveBoundNode('') === view.node, view.nodeShelfDaily.children.length === 1,
            view.nodeShelfFeatured.children.length === 1, view.nodeShelfExchange.children.length === 2];
    })()`),
        [true, true, true, true],
    );
    assert.equal(
        await evaluate(`(() => {
        const root = cc.director.getScene().getComponentInChildren('boot.GameRoot');
        const descriptor = root.uiManager.windows.descriptors.get('lobby.home-page').descriptor;
        const shopPrefab = cc.assetManager.getBundle('res-lobby').get('prefabs/LobbyShopPopup', cc.Prefab);
        try { descriptor.createView(shopPrefab).node.destroy(); } catch (error) { return error.code; }
    })()`),
        'FORGE_PREFAB_VIEW_ROOT',
    );
    await delay(450);
    const shop = await snap();
    assert.ok(
        shop.blockers.length === 1 && shop.blockers[0].visible && shop.blockers[0].width > 0,
        JSON.stringify(shop.blockers),
    );
    // A second press at the actual shop opener must not reach the page under the modal.
    await click(home.buttons.btn_shop);
    await delay(400);
    assert.equal((await snap()).popups.length, 1);
    assert.equal(await evaluate('window.forgeShopClicks'), 1);
    const cardState = () =>
        evaluate(`(() => {
        const view = cc.director.getScene().getComponentInChildren('lobby.LobbyShopPopup');
        const read = (card) => ({
            action: card.lblAction?.string,
            reward: card.lblReward?.string,
            interactable: Boolean(card.btnAction?.interactable),
            locked: Boolean(card.nodeLock?.active),
        });
        const cards = view.node.getComponentsInChildren('lobby.ShopGoodsCard').filter(c => c.node.activeInHierarchy);
        return Object.fromEntries(cards.map(c => [c.node.name, read(c)]));
    })()`);
    const cardIds = () =>
        evaluate(`cc.director.getScene().getComponentsInChildren('lobby.ShopGoodsCard')
        .filter(c => c.node.activeInHierarchy).map(c => c.node.uuid).sort()`);
    const originalCards = await cardIds();
    assert.equal(originalCards.length, 4);
    const offers = await cardState();
    assert.equal(offers.card_goods_1001.action, '免费领取');
    assert.equal(offers.card_goods_1002.reward, '+100 钻石');
    assert.equal(offers.card_goods_1004.locked, true);
    await click(shop.buttons.btn_goods_1001);
    await until(async () => (await cardState()).card_goods_1001.action === '今日已领', 'free reward caption');
    assert.equal((await cardState()).card_goods_1002.reward, '+100 钻石');
    await click(shop.buttons.btn_goods_1002);
    await until(async () => (await cardState()).card_goods_1002.reward === '+50 钻石', 'second purchase reward');
    await until(async () => (await cardState()).card_goods_1004.locked === false, 'chain pack unlocked live');
    await until(async () => /金币: 20 .*钻石: 120/.test((await snap()).wallet), 'first purchase double reward');
    await click(shop.buttons.btn_close);
    await until(async () => (await snap()).popups.length === 0, 'shop closed');
    await click(home.buttons.btn_shop);
    await until(async () => (await cardIds()).length === 4, 'shop reopened');
    assert.deepEqual(await cardIds(), originalCards);
    assert.equal((await cardState()).card_goods_1001.action, '今日已领');
    await until(
        () =>
            evaluate(
                "cc.director.getScene().getComponentInChildren('lobby.LobbyShopPopup').session.isInputLocked() === false",
            ),
        'reopened shop ready',
    );
    await click((await snap()).buttons.btn_close);
    await until(async () => (await snap()).popups.length === 0, 'reused shop closed');
    const before = (await snap()).wallet;
    // Hold the real bundle callback, then deliver the same engine event the native back bridge receives.
    await evaluate(`(() => {
        const load = cc.assetManager.loadBundle;
        cc.assetManager.loadBundle = function(name, ...args) {
            if (name === 'code-battle') {
                window.forgeResumeBundle = () => { cc.assetManager.loadBundle = load; load.call(cc.assetManager, name, ...args); };
                return;
            }
            return load.call(this, name, ...args);
        };
    })()`);
    await click(home.buttons.btn_play);
    await until(() => evaluate('typeof window.forgeResumeBundle === "function"'), 'cold battle request');
    await evaluate(
        "System.import('cc').then(e => e.input._emitEvent(new e.EventKeyboard(e.KeyCode.MOBILE_BACK, e.Input.EventType.KEY_DOWN)))",
    );
    assert.deepEqual(await pageStack(), ['lobby.home-page']);
    await evaluate('window.forgeResumeBundle()');
    await until(() => evaluate("!!cc.assetManager.getBundle('code-battle')"), 'late battle bundle');
    assert.deepEqual(await pageStack(), ['lobby.home-page']);
    assert.ok(!(await snap()).buttons.btn_settle);
    await click(home.buttons.btn_play);
    const crop = await until(async () => (await snap()).buttons.btn_harvest, 'ripe crop');
    await click(crop);
    await until(async () => !(await snap()).buttons.btn_harvest, 'harvest registered');
    await click((await snap()).buttons.btn_settle);
    const expectedGold = Number(/金币: ([0-9]+)/.exec(before)[1]) + 30;
    await until(async () => (await snap()).wallet?.startsWith('金币: ' + expectedGold + ' '), '30 gold settlement');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    activeSession = sessionId;
    await watchErrors();
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window.forgeSaveWrites=0;
        for(const method of ['setItem','removeItem']){
            const old=Storage.prototype[method];
            Storage.prototype[method]=function(key,...args){if(key.startsWith('yzforge:'))window.forgeSaveWrites++;
                return old.call(this,key,...args);};
        }`,
    });
    await send('Page.navigate', { url });
    await until(
        () =>
            evaluate(
                "window.cc?.director?.getScene()?.getComponentsInChildren(cc.Label).some(l=>l.node.name==='StartupMessage' && l.string.includes('其他标签页'))",
            ),
        'second tab denied before opening save',
    );
    assert.equal(await evaluate('window.forgeSaveWrites'), 0);
    activeSession = undefined;
    await send('Page.navigate', { url: 'about:blank' });
    activeSession = sessionId;
    await until(
        () =>
            evaluate("navigator.locks.query().then(locks=>!locks.held.some(lock=>lock.name==='forge/save/yzforge:'))"),
        'previous page releases save',
    );
    // A fresh JS realm intercepts the composition root before its first start; both save and bundle loader are real.
    await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window.forgeLobbyLoads=0;
        const watch=setInterval(()=>{
            const Root=window.cc?.js?.getClassByName('boot.GameRoot');
            if(!Root) return;
            clearInterval(watch);
            const start=Root.prototype.start;
            Root.prototype.start=function(){
                this.initialBattleStage=1;
                const manager=cc.assetManager;
                for(const method of ['getBundle','loadBundle']){
                    const original=manager[method];
                    manager[method]=function(name,...args){
                        if(name==='code-lobby' && !window.forgeAllowLobby){window.forgeLobbyLoads++;throw Error('Cold battle requested lobby');}
                        return original.call(this,name,...args);
                    };
                }
                window.forgeBattleBoot=true;
                return start.call(this);
            };
        },0);`,
    });
    await send('Page.reload', { ignoreCache: true });
    await until(() => evaluate('!!window.forgeBattleBoot'), 'cold battle startup override');
    const standaloneCrop = await until(async () => {
        const state = await evaluate(
            `(() => { const scene=cc.director.getScene();return {busy:scene?.getComponentsInChildren(cc.Label).find(l=>l.node.name==='StartupMessage')?.string,lobby:window.forgeLobbyLoads}; })()`,
        );
        assert.ok(!state.busy && !state.lobby, JSON.stringify(state));
        return (await snap()).buttons.btn_harvest;
    }, 'cold harvest without lobby');
    await click(standaloneCrop);
    await until(async () => !(await snap()).buttons.btn_harvest, 'cold harvest registered');
    assert.equal(await evaluate('window.forgeLobbyLoads'), 0);
    await click((await snap()).buttons.btn_settle);
    const retry = await until(
        async () => (await snap()).buttons.btn_retry_lobby,
        'recoverable lobby failure after committed settlement',
    );
    assert.ok((await evaluate('window.forgeLobbyLoads')) > 0);
    assert.equal(
        await evaluate("JSON.parse(JSON.parse(localStorage.getItem('yzforge:account.wallet')).payload).state.gold"),
        expectedGold + 30,
    );
    await evaluate('window.forgeAllowLobby=true');
    await click(retry);
    await until(
        async () => (await snap()).wallet?.startsWith('金币: ' + (expectedGold + 30) + ' '),
        'persisted wallet after handoff and cold battle',
    );
    // Seed the collision after reservation. New runs now skip already ambiguous order IDs.
    await click((await snap()).buttons.btn_play);
    const pendingCrop = await until(async () => (await snap()).buttons.btn_harvest, 'harvest on ambiguous run');
    const storageModule = new URL('../../assets/forge/core/storage.ts', import.meta.url).href;
    const runId = await evaluate(`(async () => {
        const {writeDualSlot} = await System.import(${JSON.stringify(storageModule)});
        const app = cc.director.getScene().getComponentInChildren('boot.GameRoot');
        const scope = app.scope.child('preview-recovery');
        const {account, toasts} = await app.uiManager.windows.descriptors.get('lobby.home-page').descriptor.prepare(scope);
        const wallet = account.wallet, journal = wallet.journal;
        const runId = journal.get({id:'account.action_sequence', version:1, defaultValue:()=>0, validate:Number.isSafeInteger});
        const orderId = 'battle:' + runId;
        const foreign = {orderId:'wallet.' + orderId, seq:1, channel:'battle', productId:'stage_clear',
            payload:30, status:'committed', createdAtMs:1, checksum:'legacy'};
        writeDualSlot(journal.disk, journal.prefix,
            {id:'receipt.account.wallet.' + encodeURIComponent(orderId), version:1, defaultValue:()=>foreign, validate:v=>!!v}, foreign, 1);
        window.forgeRewardMessages = [];
        const show = toasts.show;
        toasts.show = function(message,...rest) {window.forgeRewardMessages.push(message); return show.call(this,message,...rest);};
        window.forgePendingBattles = () => wallet.listPendingBattles();
        return runId;
    })()`);
    await click(pendingCrop);
    await until(async () => !(await snap()).buttons.btn_harvest, 'pending harvest registered');
    await click((await snap()).buttons.btn_settle);
    await until(async () => (await snap()).buttons.btn_play, 'left battle with an unresolved reward');
    assert.deepEqual(await evaluate('window.forgePendingBattles()'), [{ runId, harvestedFruit: 3, earnedGold: 30 }]);
    assert.ok((await snap()).wallet.startsWith('金币: ' + (expectedGold + 30) + ' '));
    const messages = await evaluate('window.forgeRewardMessages');
    assert.equal(messages.filter((message) => message.includes('待核对')).length, 1);
    assert.ok(messages.every((message) => !message.includes('获得')));
    assert.deepEqual(unexpected, []);
    console.log(
        'Creator preview passed: shop and card reuse, battle settlement, ambiguous reward retained, cold battle, two-tab exclusion, handoff and lobby retry.',
    );
    await send('Browser.close');
} finally {
    ws?.close();
    browser.kill();
    await exited;
    if (dirname(await realpath(profile)) === base && basename(profile).startsWith('forge-preview-'))
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
