import { LobbyAssets, LobbyShopPopupKey, resolveShopIconAsset } from '@code/shared/contracts/lobby-contract';
import type { LobbyViewContext } from '../LobbyModuleEntry';
import { NodePool } from '@forge/runtime';
import { bindPreviewItem, createCocosNodeHost, watchCocosViewport } from '@forge/runtime/cocos-bridge';
import { definePopup } from '@forge/runtime/cocos-views';
import { _decorator, Color, Graphics, Layout, Mask, Node, ScrollView, UITransform, view } from 'cc';
import type { AssetCacheContract, ScopeContract, ViewSessionHandle } from '@forge/contracts';
import { effect, forgeInvariant } from '@forge/core';
import type { ToastPort } from '@code/shared/contracts/app-contract';
import { ShopCardStyle, ShopShelf, TbShopItems } from '@code/shared/contracts/cfg/schema';
import type { AccountStore } from '../account/AccountStore';
import { LobbyShopPopupBinding } from './LobbyShopPopupBinding.ts';
import { LobbyShopViewModel } from './LobbyShopViewModel.ts';
import { ShopGoodsCard } from './ShopGoodsCard.ts';

const { ccclass } = _decorator;
const cardHost = createCocosNodeHost();

/** 商店挂载时所需的数据，由弹窗声明的 prepare 填齐。 */
export interface LobbyShopDeps {
    /** 执行领取、兑换与规则判定的账户。 */
    readonly account: AccountStore;
    /** 商品配置表（支持任意数量与多样式商品）。 */
    readonly shopTable: TbShopItems;
    /** 按 iconKey 懒加载商品图标并随弹窗生命周期自动释放。 */
    readonly assets: AssetCacheContract;
    /** 向玩家显示操作结果。 */
    readonly toasts: ToastPort;
}

/**
 * 补给商店弹窗。
 * 完全由 Luban TbShopItems 的 shelf 与 cardStyle 驱动，把免费条形卡、金色特惠大横幅、
 * 双列标准卡动态实例化到对应货架，零硬编码商品 ID。
 */
@ccclass('lobby.LobbyShopPopup')
export class LobbyShopPopup extends LobbyShopPopupBinding<void, void, LobbyShopDeps> {
    private readonly cardPools = new Map<ShopCardStyle, NodePool<Node>>();

    /** 启用框架内置的弹窗缩放淡入淡出。 */
    protected override enableDefaultPopupTransition = true;

    /** 动态生成多样式商品卡，订阅 ViewModel 状态并绑定点击与关闭事件。 */
    protected override onBind(session: ViewSessionHandle<void, void>, deps: LobbyShopDeps): void {
        const { account, shopTable, assets, toasts } = deps;
        const vm = new LobbyShopViewModel(account, shopTable);

        this.lblTitle.string = '庄园补给商店';

        const scrim = this.nodeScrim.getComponent(Graphics);
        if (scrim) {
            scrim.clear();
            scrim.fillColor = new Color(24, 14, 8, 165);
            scrim.rect(-1600, -1200, 3200, 2400);
            scrim.fill();
        }

        const applyViewportFit = () => {
            const vis = view.getVisibleSize();
            const fit = Math.min(1, (vis.width - 24) / 860, (vis.height - 48) / 900);
            this.nodeViewportFit.setScale(fit, fit, 1);
        };
        applyViewportFit();
        watchCocosViewport(session.scope, applyViewportFit, this.nodeViewportFit, false);

        this.bindText(this.lblGold, vm.goldText);
        this.bindText(this.lblDiamonds, vm.diamondsText);

        // 点击和订阅随交互结束。卡片及其贴图保留到退场动画播完，再归还到该弹窗的模板池。
        const { visualScope } = session;
        for (const item of vm.items) {
            let pool = this.cardPools.get(item.cardStyle);
            if (!pool) {
                const template = this.resolveTemplate(item.cardStyle);
                pool = this.scope.own(new NodePool(cardHost, () => cardHost.cloneNode(template)));
                this.cardPools.set(item.cardStyle, pool);
            }
            const cardNode = pool.acquire(visualScope);
            cardNode.name = `card_goods_${item.id}`;
            this.resolveShelf(item.shelf).addChild(cardNode);

            const card = cardNode.getComponent(ShopGoodsCard);
            forgeInvariant(
                card?.btnAction,
                'SHOP_CARD_BINDING_MISSING',
                `Missing ShopGoodsCard or btnAction on ${this.resolveTemplate(item.cardStyle).name}`,
            );
            card.btnAction.node.name = 'btn_goods';
            bindPreviewItem(cardNode, item.id, visualScope);

            if (card.sprIcon) this.bindSprite(card.sprIcon, () => resolveShopIconAsset(item.iconKey), assets);

            const itemSig = vm.itemView(item.id);
            effect(() => {
                card.applyPresentation(itemSig());
            }, session.scope);

            this.bindClick(card.btnAction, () => {
                try {
                    toasts.show(vm.buy(item.id).toast);
                } catch (error) {
                    console.error('[Shop] Cannot save exchange', error);
                    toasts.show('本次操作暂未确认，请检查存档后重试');
                }
            });
        }

        this.layoutShelves(visualScope);

        this.bindClick(this.btnClose, () => {
            void session.finish();
        });
    }

    /** 保留预制体的单行布局。商品超出货架时按实际卡宽换行，钱包和关闭按钮留在滚动区外。 */
    private layoutShelves(scope: ScopeContract): void {
        const shelves = [this.nodeShelfDaily, this.nodeShelfFeatured, this.nodeShelfExchange];
        const parent = shelves[0].parent!;
        const width = shelves[0].getComponent(UITransform)!.width;
        const gap = this.nodeShelfExchange.getComponent(Layout)!.spacingX;
        const rows = shelves.map((shelf) => {
            const transform = shelf.getComponent(UITransform)!;
            const layout = shelf.getComponent(Layout)!;
            const cards = shelf.children.map((node) => node.getComponent(UITransform)!);
            return {
                shelf,
                transform,
                layout,
                cards,
                height: transform.height,
                anchor: transform.anchorPoint.clone(),
                position: shelf.position.clone(),
                index: shelf.getSiblingIndex(),
            };
        });
        const fits = rows.every(
            ({ cards, height, shelf }) =>
                cards.every((card) => card.height <= height) &&
                (shelf === this.nodeShelfExchange
                    ? cards.reduce((sum, card) => sum + card.width + gap, -gap) <= width
                    : cards.length <= 1),
        );
        if (fits) {
            for (const row of rows) row.layout.updateLayout(true);
            return;
        }

        const top = rows[0].position.y + rows[0].height / 2;
        const bottom = rows[2].position.y - rows[2].height / 2;
        const padding = 8;
        const height = top - bottom + padding * 2;
        const makeNode = (name: string, owner: Node, w: number, h: number) => {
            const node = new Node(name);
            node.layer = owner.layer;
            const transform = node.addComponent(UITransform);
            transform.setAnchorPoint(0.5, 1);
            transform.setContentSize(w, h);
            owner.addChild(node);
            return node;
        };
        const root = makeNode('ShopScroll', parent, width + padding * 2, height);
        root.setPosition(0, top + padding);
        const viewport = makeNode('View', root, width + padding * 2, height);
        viewport.addComponent(Mask);
        const content = makeNode('Content', viewport, width + padding * 2, height);
        // keepOne 会在下次挂载时重新解析生成绑定，退场后先恢复原路径和布局。
        scope.onDispose(() => {
            for (const row of rows) {
                row.shelf.setParent(parent);
                row.shelf.setSiblingIndex(row.index);
                row.shelf.setPosition(row.position);
                row.transform.setAnchorPoint(row.anchor);
                row.transform.height = row.height;
                row.layout.enabled = true;
            }
            root.destroy();
        });
        let y = padding;
        for (const { shelf, layout, transform, cards } of rows) {
            if (!cards.length) continue;
            layout.enabled = false;
            shelf.setParent(content);
            transform.setAnchorPoint(0.5, 1);
            let x = 0,
                lineHeight = 0,
                offset = 0;
            for (const card of cards) {
                if (x && x + card.width > width) {
                    offset += lineHeight + 12;
                    x = 0;
                    lineHeight = 0;
                }
                card.node.setPosition(x + (card.width - width) / 2, -offset - card.height / 2);
                x += card.width + gap;
                lineHeight = Math.max(lineHeight, card.height);
            }
            transform.height = offset + lineHeight;
            shelf.setPosition(0, -y);
            y += transform.height + 24;
        }
        content.getComponent(UITransform)!.height = Math.max(height, y - 24 + padding);
        const scroll = root.addComponent(ScrollView);
        scroll.horizontal = false;
        scroll.content = content;
    }

    private resolveTemplate(style: ShopCardStyle): Node {
        switch (style) {
            case ShopCardStyle.FREE_BAR:
                return this.tmplCardFree;
            case ShopCardStyle.FEATURED_BANNER:
                return this.tmplCardFeatured;
            case ShopCardStyle.STANDARD_CARD:
            default:
                return this.tmplCardStandard;
        }
    }

    private resolveShelf(shelf: ShopShelf): Node {
        switch (shelf) {
            case ShopShelf.DAILY:
                return this.nodeShelfDaily;
            case ShopShelf.FEATURED:
                return this.nodeShelfFeatured;
            case ShopShelf.EXCHANGE:
            default:
                return this.nodeShelfExchange;
        }
    }
}

/** 商店弹窗的注册声明，在打开时加载商品表并准备账户、资源缓存与提示服务。 */
export const ShopPopup = definePopup({
    key: LobbyShopPopupKey,
    prefab: LobbyAssets.shopPrefab,
    component: LobbyShopPopup,
    tests: [
        'tests/starter-slices.test.ts',
        'tests/slice-reactivity.test.ts',
        'tests/sample-game.test.ts',
        'tools/forge/preview-smoke.mjs',
    ],
    cache: 'keepOne',
    tables: { shopTable: [LobbyAssets.shopItemsTable, TbShopItems] },
    prepare({ account, assets, toasts }: LobbyViewContext, _params, tables) {
        return { account, assets, toasts, ...tables };
    },
});
