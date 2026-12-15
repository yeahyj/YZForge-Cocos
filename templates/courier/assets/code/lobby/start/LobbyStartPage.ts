import { _decorator, Color, Graphics, type Node } from 'cc';
import { definePage } from '@forge/runtime/cocos-views';
import type { ViewSessionHandle } from '@forge/contracts';
import { StartPageKey, startPrefab, InfoPopupKey, type StartContext } from '@code/shared/contracts/app-contract';
import { LobbyStartPageBinding } from './LobbyStartPageBinding.ts';
import { fit, paint } from './style.ts';
import { effect } from '@forge/core';
import { CourierStore } from './CourierStore.ts';
import { CourierViewModel } from './CourierViewModel.ts';

const { ccclass } = _decorator;
const color = (hex: string) => new Color().fromHEX(hex);
const cream = '#FFF1CE',
    mint = '#6FF0C0',
    sun = '#FFC568',
    coral = '#FF8368',
    navy = '#0A2940';

/** 高亮可走的相邻格，航标图形与颜色一起表达格子的用途。 */
function draw(node: Node, { icon, available, ready }: ReturnType<CourierViewModel['cell']>) {
    const g = node.getComponent(Graphics) ?? node.addComponent(Graphics);
    g.clear();
    const box = (x: number, y: number, w: number, h: number, r: number, fill: string) => {
        g.fillColor = color(fill);
        g.roundRect(x, y, w, h, r);
        g.fill();
    };
    const line = (stroke: string, points: number[], width = 4, fill = false) => {
        g.strokeColor = g.fillColor = color(stroke);
        g.lineWidth = width;
        g.moveTo(points[0], points[1]);
        for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
        if (fill) {
            g.close();
            g.fill();
        } else g.stroke();
    };
    const circle = (x: number, y: number, r: number, c: string) => {
        g.fillColor = color(c);
        g.circle(x, y, r);
        g.fill();
    };
    box(-82, -82, 164, 164, 24, available ? mint : icon === 'boat' ? sun : '#305774');
    box(-78, -78, 156, 156, 20, available ? '#1B5866' : icon === 'boat' ? '#135261' : '#163E58');
    for (const i of [-1, 1]) line('#316178', [i * 40 - 12, -50, i * 40, -47, i * 40 + 12, -50], 3);
    if (icon === 'boat') {
        circle(28, 26, 14, sun);
        line(cream, [-45, -13, 43, -13, 26, -37, -21, -37], 1, true);
        line(cream, [-5, 50, -5, -15], 5);
        line(sun, [-12, 40, -12, -5, -43, -5], 1, true);
        line(coral, [2, 30, 2, -5, 32, -5], 1, true);
    } else if (icon === 'port') {
        if (ready) circle(0, 30, 29, '#368C7C');
        line(cream, [-22, -37, 22, -37, 13, 19, -13, 19], 1, true);
        line(coral, [-16, 7, 16, 7, 19, -10, -19, -10], 1, true);
        box(-17, 20, 34, 22, 3, ready ? mint : sun);
        line(coral, [-24, 42, 0, 59, 24, 42], 1, true);
        box(-34, -43, 68, 8, 4, cream);
        for (const i of [-1, 1]) line(ready ? mint : sun, [i * 26, 30, i * 48, 30], 4);
    } else if (icon === 'first' || icon === 'second') {
        box(-42, -26, 84, 56, 8, cream);
        line('#DF9152', [-41, 23, 0, -5, 41, 23], 4);
        circle(0, -4, 10, coral);
    } else if (icon === 'reef') {
        line('#68889D', [-50, -26, -13, 38, 0, 19, 16, 33, 50, -26], 1, true);
        line(cream, [-25, 18, -13, 38, 0, 19], 4);
    } else if (icon === 'tide') {
        for (const y of [17, -2, -21]) line(coral, [-40, y, -20, y + 6, 0, y - 2, 20, y + 6, 40, y], 6);
    } else if (available) {
        circle(0, 0, 11, mint);
        circle(0, 0, 5, '#1B5866');
    } else {
        line('#335A74', [-19, 4, 0, 9, 19, 4], 4);
    }
}

@ccclass('lobby.LobbyStartPage')
export class LobbyStartPage extends LobbyStartPageBinding<void, void, StartContext<Node>> {
    protected override onBind(session: ViewSessionHandle<void, void>, { ui }: StartContext<Node>) {
        fit(this.forgePanel!, session.scope);
        paint(this.forgePanel!, navy);
        paint(this.btnOpen.node, mint);
        paint(this.btnReset.node, sun);
        this.lblTitle.color = color(cream);
        this.lblNote.color = color(mint);
        const vm = new CourierViewModel(new CourierStore(session.scope));
        this.bindText(this.lblTitle, vm.title);
        this.bindText(this.lblNote, vm.status);
        const cells = [
            this.btnA,
            this.btnB,
            this.btnC,
            this.btnD,
            this.btnE,
            this.btnF,
            this.btnG,
            this.btnH,
            this.btnI,
        ];
        for (const [i, button] of cells.entries()) {
            this.bindClick(button, () => vm.tap(i));
            effect(() => draw(button.node, vm.cell(i)), session.scope);
        }
        this.bindClick(this.btnOpen, () => {
            void ui
                .open(InfoPopupKey, '沿亮边移动，收齐两封信后抵达灯塔。避开礁石和红浪。点小船可撤回。', {
                    owner: session.scope,
                })
                .then((result) => {
                    if (result.status === 'failed') console.error(result.error);
                });
        });
        this.bindClick(this.btnReset, () => {
            if (!vm.started) return vm.restart();
            void ui
                .confirm('重新开始全部三段航程？', {
                    owner: session.scope,
                    title: '返回起点',
                    accept: '重开',
                    cancel: '继续航行',
                })
                .then((ok) => {
                    if (ok) session.scope.commit(() => vm.restart());
                })
                .catch((error) => console.error(error));
        });
    }
}

export const StartPage = definePage({
    key: StartPageKey,
    prefab: startPrefab,
    component: LobbyStartPage,
    tests: ['tests/courier.test.ts', 'tools/forge/preview-smoke.mjs'],
    prepare(ctx: StartContext<Node>) {
        return ctx;
    },
});
