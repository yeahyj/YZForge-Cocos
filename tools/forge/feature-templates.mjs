import ts from 'typescript';
import { renderViewBinding } from './view-bindings.mjs';

const pascalCase = (slug) =>
    slug
        .split('-')
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join('');

export function describeFeature([kind, name], flags) {
    if (!['page', 'popup', 'slice', 'store'].includes(kind)) throw Error('Expected page, popup, slice or store.');
    if (flags['dry-run'] && flags.write) throw Error('Choose either --dry-run or --write.');
    if (flags.layer !== undefined && (kind !== 'slice' || !['page', 'popup'].includes(flags.layer)))
        throw Error('Only new slice accepts --layer page|popup.');
    const standalone = kind === 'store' && /^[A-Z][a-zA-Z0-9]*Store$/.test(name);
    const id = standalone
        ? 'lobby.' +
          name
              .slice(0, -5)
              .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
              .toLowerCase()
        : name;
    if (!/^(lobby|battle)\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 64)
        throw Error('Expected lobby.name or battle.name (lowercase kebab-case, at most 64 characters).');
    const [domain, slug] = id.split('.');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug)) throw Error('Reserved path name ' + slug);
    const layer = kind === 'slice' ? (flags.layer ?? 'page') : kind;
    const base = pascalCase(domain) + pascalCase(slug);
    const store = standalone ? name : base + 'Store';
    const vm = base + 'ViewModel';
    const className = base.endsWith(pascalCase(layer)) ? base : base + pascalCase(layer);
    const directory = `assets/code/${domain}/${slug}`;
    const test = `tests/${domain}-${slug}.test.ts`;
    const common = { kind, id, domain, slug, directory, store, test };
    if (kind === 'store') return common;
    return {
        ...common,
        layer,
        vm,
        className,
        registeredName: domain + '.' + className,
        declaration: className + 'View',
        key: className + 'Key',
        contract: `assets/code/shared/contracts/${domain}-${slug}.ts`,
        source: `${directory}/${className}.ts`,
        binding: `${directory}/${className}Binding.ts`,
        entry: `assets/code/${domain}/${pascalCase(domain)}ModuleEntry.ts`,
        prefab: `assets/res/${domain}/prefabs/${className}.prefab`,
        assetId: `${domain}/${slug}-prefab`,
        controls: [
            { node: 'btn_add', type: 'Button', text: '+1', x: -100, y: -55 },
            { node: 'btn_close', type: 'Button', text: '关闭', x: 100, y: -55 },
            { node: 'lbl_title', type: 'Label', text: slug + ' · 0', x: 0, y: 50 },
        ],
    };
}

export function renderFeatureScripts(spec) {
    const {
        id,
        directory,
        store,
        vm,
        domain,
        slug,
        layer,
        className,
        registeredName,
        key,
        assetId,
        declaration,
        test,
    } = spec;
    const scripts = new Map();
    scripts.set(
        `${directory}/${store}.ts`,
        `
        import type { ReadonlySignal } from '@forge/contracts';
        import { signal } from '@forge/core';

        /** ${id} 的局部状态。外部通过只读信号观察变化。 */
        export class ${store} {
            private readonly value = signal(0);
            /** 当前计数。 */
            readonly count: ReadonlySignal<number> = this.value;

            /** 响应一次用户操作。 */
            increment():void { this.value.update(count => count + 1); }
        }
    `,
    );
    const testDir = '../' + directory;
    scripts.set(
        test,
        `
        import assert from 'node:assert/strict';
        import { test } from 'node:test';
        import { ${store} } from '${testDir}/${store}';
        ${vm ? `import { ${vm} } from '${testDir}/${vm}';` : ''}

        test('${id} updates a single instance and leaves other instances untouched', () => {
            const store = new ${store}();
            const other = new ${store}();
            ${
                vm
                    ? `const vm = new ${vm}(store);
            assert.equal(vm.title(), '${slug} · 0');
            vm.increment();
            assert.equal(vm.title(), '${slug} · 1');`
                    : `store.increment();`
            }
            assert.equal(store.count(), 1);
            assert.equal(other.count(), 0);
        });`,
    );
    if (!layer) return scripts;
    scripts.set(
        spec.contract,
        `
        import { defineAssetKey, defineViewKey } from '@forge/contracts';

        /** 打开 ${id} 使用的跨包视图键。 */
        export const ${key}=defineViewKey<void, void, '${layer}'>('${id}','${layer}');
        /** 视图根预制体。 */
        export const ${className}Prefab=defineAssetKey<'Prefab'>('${assetId}','res-${domain}','prefabs/${className}','Prefab');`,
    );
    scripts.set(
        `${directory}/${vm}.ts`,
        `
        import { computed } from '@forge/core';
        import type { ${store} } from './${store}';

        /** 将 ${id} 状态转换成可直接绑定的界面值。 */
        export class ${vm} {
            /** 随计数变化的标题。 */
            readonly title = computed(() => '${slug} · ' + this.store.count());

            constructor(private readonly store: ${store}) {}

            /** 处理加一按钮。 */
            increment():void { this.store.increment(); }
        }`,
    );
    scripts.set(
        spec.binding,
        renderViewBinding({
            className: className + 'Binding',
            fields: spec.controls.map(({ node, type }) => ({
                name: node.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
                path: 'Panel/' + node,
                component: { module: 'cc', name: type, serialized: 'cc.' + type },
            })),
        }),
    );
    const define = layer === 'popup' ? 'definePopup' : 'definePage';
    scripts.set(
        spec.source,
        `
        import { _decorator } from 'cc';
        import type { ViewSessionHandle } from '@forge/contracts';
        import { ${define} } from '@forge/runtime/cocos-views';
        import { ${key}, ${className}Prefab } from '../../shared/contracts/${domain}-${slug}';
        import { ${store} } from './${store}';
        import { ${vm} } from './${vm}';
        import { ${className}Binding } from './${className}Binding';

        const { ccclass } = _decorator;

        /** ${id} 的会话视图。 */
        @ccclass('${registeredName}')
        export class ${className} extends ${className}Binding<void,void,${vm}> {
            ${layer === 'popup' ? '/** 为内部面板启用默认入场和退场动效。 */\nprotected override enableDefaultPopupTransition = true;' : ''}

            /** 绑定与监听均随本次会话释放。 */
            protected override onBind(session: ViewSessionHandle<void,void>, vm: ${vm}):void {
                this.bindText(this.lblTitle, vm.title);
                this.bindClick(this.btnAdd, () => vm.increment());
                this.bindClick(this.btnClose, () => { void session.finish(); });
            }
        }

        /** 在所属分包安装时注册，每次打开都会创建独立的状态。 */
        export const ${declaration}=${define}({
            key: ${key},
            prefab: ${className}Prefab,
            component: ${className},
            tests: ['${test}'],
            prepare(){return new ${vm}(new ${store}());}
        });`,
    );
    return scripts;
}

/** Only extend the directly executed registerViews array of the matching installer. */
export function registerFeature(spec, source) {
    const tree = ts.createSourceFile(spec.entry, source, ts.ScriptTarget.Latest, true);
    if (tree.parseDiagnostics.length) throw Error('Fix syntax errors in ' + spec.entry);
    const imports = tree.statements.filter(ts.isImportDeclaration);
    const helpers = new Set();
    for (const stmt of imports) {
        const clause = stmt.importClause;
        if (clause?.isTypeOnly || stmt.moduleSpecifier.text !== '@forge/runtime/cocos-views') continue;
        for (const el of clause?.namedBindings?.elements ?? []) {
            if (!el.isTypeOnly && (el.propertyName ?? el.name).text === 'registerViews') helpers.add(el.name.text);
        }
    }
    const lists = [];
    const exported = (node) => node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isStatic = (node) => node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
    function visit(node) {
        if (ts.isIdentifier(node) && node.text === spec.declaration)
            throw Error('Identifier already in use: ' + spec.declaration);
        if (ts.isClassDeclaration(node) && exported(node) && spec.entry.endsWith('/' + node.name?.text + '.ts')) {
            for (const method of node.members) {
                if (!ts.isMethodDeclaration(method) || method.name.getText() !== 'install' || isStatic(method))
                    continue;
                for (const stmt of method.body?.statements ?? []) {
                    if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) break;
                    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue;
                    const call = stmt.expression;
                    if (helpers.has(call.expression.getText())) lists.push(call.arguments[1]);
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(tree);
    const list = lists[0];
    if (lists.length !== 1 || !list || !ts.isArrayLiteralExpression(list))
        throw Error('Expected one direct registerViews(ctx, [...]) inside install in ' + spec.entry);
    const insertion = list.elements.at(-1)?.end ?? list.getStart() + 1;
    const added = (list.elements.length ? ', ' : '') + spec.declaration;
    const first = imports[0].getStart();
    const line = `import { ${spec.declaration} } from './${spec.slug}/${spec.className}';\n`;
    return source.slice(0, first) + line + source.slice(first, insertion) + added + source.slice(insertion);
}
