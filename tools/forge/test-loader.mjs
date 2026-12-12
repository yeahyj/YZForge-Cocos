import { access, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const importMapUrl = new URL('../../import-map.json', import.meta.url);
// 测试与 Creator 使用同一份别名。配置损坏时直接报告源文件，避免回退到其他包。
const { imports } = JSON.parse(readFileSync(importMapUrl, 'utf8'));
const importMapEntries = Object.entries(imports).sort(([a], [b]) => b.length - a.length);

async function tryResolveTsCandidates(baseUrl) {
    const href = baseUrl.href;
    const candidates = /\.(?:[cm]?js|tsx?|json|node)$/i.test(href)
        ? [new URL(href)]
        : [new URL(`${href}.ts`), new URL(`${href.replace(/\/$/, '')}/index.ts`)];
    for (const candidate of candidates) {
        try {
            await access(candidate);
            return { url: candidate.href, shortCircuit: true };
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
    }
    return null;
}

export async function resolve(specifier, context, next) {
    if (specifier === 'cc' || specifier.startsWith('cc/')) {
        return next(specifier, context);
    }
    for (const [alias, target] of importMapEntries) {
        if (alias.endsWith('/') && specifier.startsWith(alias)) {
            const rest = specifier.slice(alias.length);
            const mapped = new URL(target + rest, importMapUrl);
            const hit = await tryResolveTsCandidates(mapped);
            if (hit) return hit;
        } else if (specifier === alias) {
            const mapped = new URL(target, importMapUrl);
            const hit = await tryResolveTsCandidates(mapped);
            if (hit) return hit;
        }
    }
    if (/^\.{1,2}\//.test(specifier) && !/\.(?:[cm]?js|tsx?|json|node)$/i.test(specifier) && context.parentURL) {
        const hit = await tryResolveTsCandidates(new URL(specifier, context.parentURL));
        if (hit) return hit;
    }
    if (specifier.startsWith('file://')) {
        const hit = await tryResolveTsCandidates(new URL(specifier));
        if (hit) return hit;
    } else if (/^[A-Za-z]:[\\/]/.test(specifier)) {
        const hit = await tryResolveTsCandidates(pathToFileURL(specifier));
        if (hit) return hit;
    }
    return next(specifier, context);
}

export async function load(url, context, next) {
    if (url.endsWith('.ts'))
        return {
            format: 'module',
            shortCircuit: true,
            source: ts.transpileModule(await readFile(new URL(url), 'utf8'), {
                fileName: url,
                compilerOptions: {
                    target: ts.ScriptTarget.ES2022,
                    module: ts.ModuleKind.ESNext,
                    experimentalDecorators: true,
                },
            }).outputText,
        };
    return next(url, context);
}
