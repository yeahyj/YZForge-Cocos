import ts from 'typescript';
import { renderViewBinding } from './view-bindings.mjs';
import { featureDomains, layoutIssue } from './project-files.mjs';

const pascalCase = (slug) =>
    slug
        .split('-')
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join('');

export function describeFeature([kind, name], flags, layout) {
    if (!['page', 'popup', 'slice', 'store', 'gameplay'].includes(kind))
        throw Error('Expected page, popup, slice, store or gameplay.');
    if (flags['dry-run'] && flags.write) throw Error('Choose either --dry-run or --write.');
    if (flags.layer !== undefined && (kind !== 'slice' || !['page', 'popup'].includes(flags.layer)))
        throw Error('Only new slice accepts --layer page|popup.');
    const issue = layoutIssue(layout);
    if (issue) throw Error(issue);
    const domains = featureDomains(layout);
    const defaultDomain = layout?.defaultDomain ?? domains.values().next().value;
    if (!defaultDomain) throw Error('Declare feature domains in forge.config.json under layout.features.');
    const standalone = kind === 'store' && /^[A-Z][a-zA-Z0-9]*Store$/.test(name);
    const id = standalone
        ? defaultDomain +
          '.' +
          name
              .slice(0, -5)
              .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
              .toLowerCase()
        : name;
    if (!/^[^.]+\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 64 || !domains.has(id.split('.')[0]))
        throw Error(
            'Expected <domain>.<name> (lowercase kebab-case, at most 64 characters). Configured domains: ' +
                [...domains].join(', '),
        );
    const [domain, slug] = id.split('.');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug)) throw Error('Reserved path name ' + slug);
    const layer = kind === 'slice' ? (flags.layer ?? 'page') : kind;
    const base = pascalCase(domain) + pascalCase(slug);
    const store = standalone ? name : base + 'Store';
    const vm = base + 'ViewModel';
    const className = base.endsWith(pascalCase(layer)) ? base : base + pascalCase(layer);
    const directory = `assets/code/${domain}/${slug}`;
    const test = `tests/${domain}-${slug}.test.ts`;
    const common = { kind, id, domain, slug, directory, store, test, empty: !!flags.empty };
    if (kind === 'store') return common;
    if (kind === 'gameplay') {
        if (flags.empty) throw Error('new gameplay does not accept --empty');
        return { ...common, store: base + 'Session' };
    }
    const resourceBundle = layout.resourceBundles?.['assets/res/' + domain];
    if (!resourceBundle) throw Error('Declare assets/res/' + domain + ' in layout.resourceBundles for a view.');
    return {
        ...common,
        resourceBundle,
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
            ...(flags.empty ? [] : [{ node: 'btn_add', type: 'Button', text: '+1', x: -100, y: -55 }]),
            { node: 'btn_close', type: 'Button', text: '关闭', x: flags.empty ? 0 : 100, y: -55 },
            { node: 'lbl_title', type: 'Label', text: flags.empty ? '' : slug + ' · 0', x: 0, y: 50 },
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
        empty,
    } = spec;
    const scripts = new Map();
    if (spec.kind === 'gameplay') {
        scripts.set(
            `${directory}/${store}.ts`,
            `
            import type { ReadonlySignal, ScopeContract } from '@forge/contracts';
            import { signal } from '@forge/core';
            import { CommandHistory } from '@forge/kits/command';

            /** 一局独立的玩法状态。将实际操作扩展为自己的命令类型。 */
            export class ${store} {
                private readonly history=new CommandHistory<number, number>(0, (current, delta)=>current+delta);
                private readonly current=signal(0);
                /** 可直接用于 ViewModel 的只读状态。 */
                readonly score:ReadonlySignal<number>=this.current;
                /** 传入本局的作用域，结束后不再处理迟到的操作。 */
                constructor(private readonly owner:ScopeContract) {
                    owner.onDispose(()=>this.history.reset(0));
                }
                /** 在这里实现本局规则。 */
                play(delta:number):void { this.owner.commit(()=>this.current.set(this.history.execute(delta))); }
                /** 回退上一步操作。 */
                undo():void { this.owner.commit(()=>this.current.set(this.history.undo())); }
                /** 恢复已撤销的操作。 */
                redo():void { this.owner.commit(()=>this.current.set(this.history.redo())); }
            }
        `,
        );
        scripts.set(
            test,
            `
            import assert from 'node:assert/strict';
            import { test } from 'node:test';
            import { Scope } from '@forge/core';
            import { ${store} } from '../${directory}/${store}.ts';
            test('${id} restores a move and ignores late work after leaving the game',()=>{
                const owner=new Scope('round');
                const session=new ${store}(owner);
                session.play(1);
                session.undo();
                assert.equal(session.score(),0);
                session.redo();
                assert.equal(session.score(),1);
                owner.dispose();
                session.play(2);
                assert.equal(session.score(),1);
            });
        `,
        );
        return scripts;
    }
    scripts.set(
        `${directory}/${store}.ts`,
        `
        import type { ReadonlySignal } from '@forge/contracts';
        import { signal } from '@forge/core';

        /** ${id} 的局部状态。外部通过只读信号观察变化。 */
        export class ${store} {
            ${
                empty
                    ? `private readonly value = signal('');
            /** 初始标题为空，由业务填充。 */
            readonly title: ReadonlySignal<string> = this.value;

            /** 更新当前标题。 */
            setTitle(title: string): void { this.value.set(title); }`
                    : `private readonly value = signal(0);
            /** 当前计数。 */
            readonly count: ReadonlySignal<number> = this.value;

            /** 响应一次用户操作。 */
            increment():void { this.value.update(count => count + 1); }`
            }
        }
    `,
    );
    const testDir = '../' + directory;
    const subject = vm ? 'vm' : 'store';
    const assertions = empty
        ? `store.setTitle('Title');
           assert.equal(${subject}.title(), 'Title');
           assert.equal(other.title(), '');`
        : `${vm ? `assert.equal(vm.title(), '${slug} · 0');` : ''}
           ${subject}.increment();
           ${vm ? `assert.equal(vm.title(), '${slug} · 1');` : ''}
           assert.equal(store.count(), 1);
           assert.equal(other.count(), 0);`;
    scripts.set(
        test,
        `
        import assert from 'node:assert/strict';
        import { test } from 'node:test';
        import { ${store} } from '${testDir}/${store}.ts';
        ${vm ? `import { ${vm} } from '${testDir}/${vm}.ts';` : ''}

        test('${id} updates a single instance and leaves other instances untouched', () => {
            const store = new ${store}();
            const other = new ${store}();
            ${vm ? `const vm = new ${vm}(store);` : ''}
            ${assertions}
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
        export const ${className}Prefab=defineAssetKey<'Prefab'>('${assetId}',${JSON.stringify(spec.resourceBundle)},'prefabs/${className}','Prefab');`,
    );
    scripts.set(
        `${directory}/${vm}.ts`,
        `
        ${empty ? "import type { ReadonlySignal } from '@forge/contracts';" : "import { computed } from '@forge/core';"}
        import type { ${store} } from './${store}';

        /** 将 ${id} 状态转换成可直接绑定的界面值。 */
        export class ${vm} {
            ${
                empty
                    ? `/** 当前标题。 */
            readonly title: ReadonlySignal<string>;
            constructor(store: ${store}) { this.title = store.title; }`
                    : `/** 随计数变化的标题。 */
            readonly title = computed(() => '${slug} · ' + this.store.count());

            constructor(private readonly store: ${store}) {}

            /** 处理加一按钮。 */
            increment():void { this.store.increment(); }`
            }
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
        import { ${key}, ${className}Prefab } from '../../shared/contracts/${domain}-${slug}.ts';
        import { ${store} } from './${store}.ts';
        import { ${vm} } from './${vm}.ts';
        import { ${className}Binding } from './${className}Binding.ts';

        const { ccclass } = _decorator;

        /** ${id} 的会话视图。 */
        @ccclass('${registeredName}')
        export class ${className} extends ${className}Binding<void,void,${vm}> {
            ${layer === 'popup' ? '/** 为内部面板启用默认入场和退场动效。 */\nprotected override enableDefaultPopupTransition = true;' : ''}

            /** 绑定与监听均随本次会话释放。 */
            protected override onBind(session: ViewSessionHandle<void,void>, vm: ${vm}):void {
                this.bindText(this.lblTitle, vm.title);
                ${empty ? '' : 'this.bindClick(this.btnAdd, () => vm.increment());'}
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
    const line = `import { ${spec.declaration} } from './${spec.slug}/${spec.className}.ts';\n`;
    return source.slice(0, first) + line + source.slice(first, insertion) + added + source.slice(insertion);
}
