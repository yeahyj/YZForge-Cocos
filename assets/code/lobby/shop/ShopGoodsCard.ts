import { _decorator, Button, Label, Node, Sprite, SpriteFrame, UIOpacity } from 'cc';
import { ForgeComponent } from '@forge/runtime/forge-component';
import type { ShopButtonTone, ShopItemPresentation } from './LobbyShopViewModel';

const { ccclass, property } = _decorator;

/**
 * 商店通用商品卡片组件。
 * 同一个组件可挂载在 FREE_BAR、FEATURED_BANNER、STANDARD_CARD 三种完全不同布局的模板节点上，
 * 接收 ViewModel 派生的 ShopItemPresentation，实现零硬编码、多样式数据驱动渲染。
 */
@ccclass('lobby.ShopGoodsCard')
export class ShopGoodsCard extends ForgeComponent {
    @property(Label) lblTitle: Label | null = null;
    @property(Label) lblSubtitle: Label | null = null;
    @property(Node) nodeBadge: Node | null = null;
    @property(Label) lblBadge: Label | null = null;
    @property(Label) lblReward: Label | null = null;
    @property(Label) lblHint: Label | null = null;
    @property(Button) btnAction: Button | null = null;
    @property(Sprite) sprActionBg: Sprite | null = null;
    @property(Label) lblAction: Label | null = null;
    @property(Sprite) sprIcon: Sprite | null = null;
    @property(Node) nodeLock: Node | null = null;
    @property(Label) lblLock: Label | null = null;
    @property(UIOpacity) cardOpacity: UIOpacity | null = null;

    @property(SpriteFrame) toneGreen: SpriteFrame | null = null;
    @property(SpriteFrame) toneGold: SpriteFrame | null = null;
    @property(SpriteFrame) toneBlue: SpriteFrame | null = null;
    @property(SpriteFrame) toneDisabled: SpriteFrame | null = null;

    /** 根据 ViewModel 推送的最新状态刷新卡片文案、角标、按钮色系与锁态。 */
    applyPresentation(view: ShopItemPresentation): void {
        if (this.lblTitle) this.lblTitle.string = view.title;
        if (this.lblSubtitle) this.lblSubtitle.string = view.subtitle;
        if (this.lblReward) this.lblReward.string = view.rewardText;
        if (this.lblHint) this.lblHint.string = view.hintText;
        if (this.lblAction) this.lblAction.string = view.actionLabel;

        if (this.nodeBadge) {
            const hasBadge = view.badgeText.length > 0;
            this.nodeBadge.active = hasBadge;
            if (hasBadge && this.lblBadge) this.lblBadge.string = view.badgeText;
        }

        if (this.btnAction) {
            this.btnAction.interactable = view.interactable;
            this.btnAction.node.name = `btn_goods_${view.id}`;
        }

        if (this.sprActionBg) {
            const frame = this.resolveToneFrame(view.actionTone);
            if (frame) this.sprActionBg.spriteFrame = frame;
        }

        if (this.nodeLock) {
            this.nodeLock.active = view.locked;
            if (view.locked && this.lblLock) this.lblLock.string = view.hintText;
        }

        if (this.cardOpacity) {
            this.cardOpacity.opacity = view.soldOut ? 176 : view.locked ? 215 : 255;
        }
    }

    private resolveToneFrame(tone: ShopButtonTone): SpriteFrame | null {
        switch (tone) {
            case 'green':
                return this.toneGreen;
            case 'gold':
                return this.toneGold;
            case 'blue':
                return this.toneBlue;
            case 'disabled':
                return this.toneDisabled ?? this.toneBlue;
        }
    }
}
