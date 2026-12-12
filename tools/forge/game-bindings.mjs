import { resolve } from 'node:path';
import ts from 'typescript';
import { createDiagnostic } from './diagnostics.mjs';
import { createSourceWorkspace } from './module-resolution.mjs';
import { compileViewBindings } from './view-bindings.mjs';
import { indexViewDeclarations } from './view-declarations.mjs';

function auditAuthoredAccess(root, file, tree, checker) {
    const diagnostics = [];
    const engineNamespaces = new Set();
    const report = (name) => {
        const { line, character } = tree.getLineAndCharacterOfPosition(name.getStart(tree));
        diagnostics.push(
            createDiagnostic(
                'FORGE_BINDING_UNTYPED',
                'Use a generated binding for authored children or an explicit runtime slot for dynamic children',
                { root, file, line: line + 1, column: character + 1 },
            ),
        );
    };
    for (const declaration of tree.statements) {
        if (!ts.isImportDeclaration(declaration) || declaration.moduleSpecifier.text !== 'cc') continue;
        const bindings = declaration.importClause?.namedBindings;
        if (!bindings) continue;
        if (ts.isNamespaceImport(bindings)) engineNamespaces.add(checker.getSymbolAtLocation(bindings.name));
        else
            for (const imported of bindings.elements) {
                if ((imported.propertyName ?? imported.name).text === 'find') report(imported.name);
            }
    }
    const methods = new Set(['getChildByName', 'getChildByPath', 'resolveBoundNode', 'resolveBoundComponent']);
    function checkMember(name, receiver) {
        if (
            methods.has(name.text) ||
            (name.text === 'find' &&
                receiver &&
                ts.isIdentifier(receiver) &&
                engineNamespaces.has(checker.getSymbolAtLocation(receiver)))
        )
            report(name);
    }
    function visit(node) {
        if (ts.isPropertyAccessExpression(node)) checkMember(node.name, node.expression);
        else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
            checkMember(node.argumentExpression, node.expression);
        else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent))
            checkMember(node.propertyName ?? node.name, node.parent.parent.initializer);
        else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && methods.has(node.expression.text))
            report(node.expression);
        ts.forEachChild(node, visit);
    }
    visit(tree);
    return diagnostics;
}

export async function auditGameBindings(root, config, workspace = createSourceWorkspace(), layout) {
    const { diagnostics, views, components, summary, metrics } = await compileViewBindings(root, config, { workspace });
    const index =
        components && layout
            ? indexViewDeclarations(root, layout, components, views)
            : { byId: new Map(), diagnostics: [] };
    diagnostics.push(...index.diagnostics);
    if (components) {
        const targets = new Set([...views.values()].map((view) => view.target));
        for (const issue of diagnostics) if (issue.code === 'FORGE_BINDING_ORPHAN') targets.add(issue.file);
        for (const path of components.authored) {
            if (targets.has(path)) continue;
            const file = resolve(root, path),
                source = await workspace.text(file);
            diagnostics.push(...auditAuthoredAccess(root, file, workspace.tree(file, source), components.checker));
            const script = components.byFile.get(path),
                view = views.get(path);
            if (view && (script.base !== view.className || script.baseFile !== resolve(root, view.target)))
                diagnostics.push(
                    createDiagnostic(
                        'FORGE_BINDING_NOT_CONNECTED',
                        'Extend ' + view.className + ' from ' + view.target,
                        { root, file },
                    ),
                );
        }
    }
    return {
        declarations: index.byId,
        diagnostics,
        metrics: { ...metrics, generatedClasses: summary.classes, generatedFields: summary.fields },
    };
}
